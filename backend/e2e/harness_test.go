//go:build e2e

// Package e2e runs every README demo and Kafka drill against real processes (ZL-M6): the zalo
// binary built from this tree, two or three cores, two CSes, the stats counter, and zcli driven
// through its stdin and stdout exactly as a person would type. Nothing is faked.
//
// It never touches demo data: its own Postgres database (zalo_e2e), Redis DB 2, node names
// prefixed "e2e-" (pub/sub channels are global across Redis DBs), ports 17xxx/18xxx/19xxx, and a
// random Kafka topic prefix per test. It does share the Docker brokers and Redis with everything
// else, and some drills kill or pause them, so run it alone:
//
//	scripts/e2e.sh            # in the background, log in .run/e2e.log
//	go test -tags e2e -p 1 -v -timeout 90m ./e2e/
package e2e

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/huydang/backend/internal/bus"
	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kgo"
)

const (
	e2eDB      = "zalo_e2e"
	e2eRedisDB = 2
)

var (
	root    string // repository root
	bin     string // the zalo binary built for this run
	pgURL   string // the e2e database
	brokers []string
	rdb     *redis.Client
)

// TestMain builds the binary once, creates and migrates the e2e database, and refuses to run
// without the infrastructure: an e2e run that silently skipped would prove nothing.
func TestMain(m *testing.M) {
	for _, v := range []string{"ZALO_PG", "ZALO_REDIS", "ZALO_KAFKA"} {
		if os.Getenv(v) == "" {
			fmt.Fprintf(os.Stderr, "e2e: %s not set: the e2e suite did NOT run (start docker compose --profile kafka and export it)\n", v)
			os.Exit(1)
		}
	}
	wd, _ := os.Getwd()
	root = filepath.Dir(wd)
	dir, err := os.MkdirTemp("", "zalo-e2e-bin")
	if err != nil {
		panic(err)
	}
	bin = filepath.Join(dir, "zalo")
	build := exec.Command("go", "build", "-o", bin, "./cmd/zalo")
	build.Dir, build.Stdout, build.Stderr = root, os.Stderr, os.Stderr
	if err := build.Run(); err != nil {
		fmt.Fprintln(os.Stderr, "e2e: build failed:", err)
		os.Exit(1)
	}
	if pgURL, err = createDB(os.Getenv("ZALO_PG")); err != nil {
		fmt.Fprintln(os.Stderr, "e2e: database:", err)
		os.Exit(1)
	}
	migrate := exec.Command(bin, "migrate")
	migrate.Env = env("")
	if out, err := migrate.CombinedOutput(); err != nil {
		fmt.Fprintf(os.Stderr, "e2e: migrate: %v\n%s", err, out)
		os.Exit(1)
	}
	brokers = strings.Split(os.Getenv("ZALO_KAFKA"), ",")
	rdb = redis.NewClient(&redis.Options{Addr: os.Getenv("ZALO_REDIS"), DB: e2eRedisDB})
	code := m.Run()
	stopAll()
	os.RemoveAll(dir)
	os.Exit(code)
}

// createDB returns base with its database swapped for e2eDB, creating it if needed.
func createDB(base string) (string, error) {
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, base)
	if err != nil {
		return "", err
	}
	defer conn.Close(ctx)
	var exists bool
	if err := conn.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1)`, e2eDB).Scan(&exists); err != nil {
		return "", err
	}
	if !exists {
		if _, err := conn.Exec(ctx, "CREATE DATABASE "+e2eDB); err != nil {
			return "", err
		}
	}
	u, err := url.Parse(base)
	if err != nil {
		return "", err
	}
	u.Path = "/" + e2eDB
	return u.String(), nil
}

// env is the environment of every process this suite starts: the e2e database and Redis DB,
// and home as HOME so zcli state files live in the test's own directory.
func env(home string) []string {
	out := append(os.Environ(), "ZALO_PG="+pgURL, "ZALO_REDIS_DB="+strconv.Itoa(e2eRedisDB), "ZALO_PG_REPLICA=")
	if home != "" {
		out = append(out, "HOME="+home)
	}
	return out
}

// TestEnvDoesNotUseDemoReplica keeps isolated E2E SYNC reads off the demo database even
// when the full QA runner exports a replica URL for the service gate (edges ④ and ⑤).
func TestEnvDoesNotUseDemoReplica(t *testing.T) {
	t.Setenv("ZALO_PG_REPLICA", "postgres://demo-replica/zalo")
	var replica string
	for _, item := range env("") {
		if strings.HasPrefix(item, "ZALO_PG_REPLICA=") {
			replica = strings.TrimPrefix(item, "ZALO_PG_REPLICA=")
		}
	}
	if replica != "" {
		t.Fatalf("isolated cluster inherited demo replica %q", replica)
	}
}

// ---- processes -------------------------------------------------------------------------------

// proc is one running zalo process.
type proc struct {
	name    string
	cmd     *exec.Cmd
	logPath string
	done    chan struct{}
	err     error
}

var (
	procsMu sync.Mutex
	procs   = map[*proc]bool{}
)

// stopAll terminates every process still running (end of a test, or of the suite).
func stopAll() {
	procsMu.Lock()
	all := make([]*proc, 0, len(procs))
	for p := range procs {
		all = append(all, p)
	}
	procsMu.Unlock()
	for _, p := range all {
		p.signal(syscall.SIGCONT) // a frozen process can't handle SIGTERM
		p.stop(10 * time.Second)
	}
}

// signal sends sig if the process still runs.
func (p *proc) signal(sig syscall.Signal) {
	select {
	case <-p.done:
	default:
		p.cmd.Process.Signal(sig)
	}
}

// stop sends SIGTERM and waits up to grace before SIGKILL.
func (p *proc) stop(grace time.Duration) {
	p.signal(syscall.SIGTERM)
	select {
	case <-p.done:
	case <-time.After(grace):
		p.signal(syscall.SIGKILL)
		<-p.done
	}
}

// kill is kill -9 and waits for the exit.
func (p *proc) kill() {
	p.signal(syscall.SIGKILL)
	<-p.done
}

// alive reports whether the process is still running.
func (p *proc) alive() bool {
	select {
	case <-p.done:
		return false
	default:
		return true
	}
}

// log returns the process's output so far.
func (p *proc) log() string {
	b, _ := os.ReadFile(p.logPath)
	return string(b)
}

// launch starts bin with args, logging to dir/name.log.
func launch(t *testing.T, dir, home, name string, args ...string) *proc {
	t.Helper()
	logPath := filepath.Join(dir, name+".log")
	for n := 2; ; n++ { // a restarted node gets a fresh log, so checks see only this run
		if _, err := os.Stat(logPath); err != nil {
			break
		}
		logPath = filepath.Join(dir, fmt.Sprintf("%s.%d.log", name, n))
	}
	f, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, args...)
	cmd.Env, cmd.Stdout, cmd.Stderr = env(home), f, f
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	p := &proc{name: name, cmd: cmd, logPath: logPath, done: make(chan struct{})}
	procsMu.Lock()
	procs[p] = true
	procsMu.Unlock()
	go func() {
		p.err = cmd.Wait()
		f.Close()
		procsMu.Lock()
		delete(procs, p)
		procsMu.Unlock()
		close(p.done)
	}()
	return p
}

// ---- the cluster ---------------------------------------------------------------------------

// cluster is one test's set of nodes on a clean slate.
type cluster struct {
	t      *testing.T
	bus    string // "direct" or "kafka"
	topics bus.Topics
	dir    string // logs and media
	home   string // HOME for zcli state files
	nodes  map[string]*proc
}

// corePort, csPort and adminPort place node N (1-based).
func corePort(n int) int  { return 18000 + n }
func csPort(n int) int    { return 17000 + n }
func adminPort(n int) int { return 19100 + n }

// newCluster resets Postgres and Redis DB 2 and, in kafka mode, creates this test's topics. Every
// process it starts is stopped when the test ends.
func newCluster(t *testing.T, busMode string) *cluster {
	t.Helper()
	stopAll()
	ctx := context.Background()
	for _, q := range []string{
		"TRUNCATE messages, outbox, media, media_chunks, media_jobs, e2e_devices, e2e_prekeys, e2e_mail, e2e_convs",
		"UPDATE partition_epoch SET epoch = 0",
		"DELETE FROM conv_members WHERE conv_id NOT IN (1, 2) OR user_id NOT IN ('alice', 'bob', 'carol') OR (conv_id = 1 AND user_id = 'carol')",
	} {
		sql(t, q)
	}
	if err := rdb.FlushDB(ctx).Err(); err != nil {
		t.Fatal(err)
	}
	c := &cluster{t: t, bus: busMode, dir: t.TempDir(), home: t.TempDir(), nodes: map[string]*proc{}}
	if busMode == "kafka" {
		c.topics = bus.Topics{Prefix: fmt.Sprintf("e2e.%d.", rand.Int64())}
		c.run(60*time.Second, "kafka", "init", "--topic-prefix", c.topics.Prefix)
		t.Cleanup(func() { dropTopics(c.topics) })
	}
	t.Cleanup(func() {
		if t.Failed() {
			for name, p := range c.nodes {
				t.Logf("---- %s log (tail) ----\n%s", name, tail(p.log(), 40))
			}
		}
		stopAll()
	})
	return c
}

// dropTopics deletes a kafka test's topics and groups.
func dropTopics(tp bus.Topics) {
	cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...))
	if err != nil {
		return
	}
	defer cl.Close()
	adm := kadm.NewClient(cl)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	adm.DeleteTopics(ctx, tp.Committed(), tp.DLQ(), tp.Stats(), tp.DrillISR3())
	adm.DeleteGroups(ctx, tp.Groups()...)
}

// args builds a node's command line.
func (c *cluster) args(name string) []string {
	n, _ := strconv.Atoi(name[len(name)-1:])
	switch {
	case strings.HasPrefix(name, "core-"):
		a := []string{"core", "--node", "e2e-" + name, "--listen", fmt.Sprintf("127.0.0.1:%d", corePort(n)),
			"--media-dir", filepath.Join(c.dir, "media"), "--bus", c.bus}
		if c.bus == "kafka" {
			a = append(a, "--topic-prefix", c.topics.Prefix)
		}
		return a
	case strings.HasPrefix(name, "cs-"):
		cores := []string{}
		for _, k := range []int{n, 3 - n, 3} { // own core first, like demo.sh
			if k >= 1 && k <= 3 {
				cores = append(cores, fmt.Sprintf("http://127.0.0.1:%d", corePort(k)))
			}
		}
		return []string{"cs", "--node", "e2e-" + name, "--listen", fmt.Sprintf("127.0.0.1:%d", csPort(n)),
			"--admin", fmt.Sprintf("127.0.0.1:%d", adminPort(n)), "--core", strings.Join(cores, ",")}
	case name == "stats":
		return []string{"stats", "--topic-prefix", c.topics.Prefix, "--instance", "e2e"}
	}
	c.t.Fatalf("unknown node %s", name)
	return nil
}

// start launches a node (extra flags appended) and waits until it is ready.
func (c *cluster) start(name string, extra ...string) *proc {
	c.t.Helper()
	p := launch(c.t, c.dir, c.home, name, append(c.args(name), extra...)...)
	c.nodes[name] = p
	c.waitReady(name)
	return p
}

// startFailing launches a node that must refuse to start, and returns its output once it exits.
func (c *cluster) startFailing(name string, args ...string) string {
	c.t.Helper()
	p := launch(c.t, c.dir, c.home, name+"-refused", args...)
	select {
	case <-p.done:
	case <-time.After(15 * time.Second):
		p.kill()
		c.t.Fatalf("%s did not refuse to start: still running after 15s\n%s", name, p.log())
	}
	if p.err == nil {
		c.t.Fatalf("%s exited 0, want a refusal\n%s", name, p.log())
	}
	return p.log()
}

// readyURL is the node's /readyz, or "" for a node without one (stats).
func readyURL(name string) string {
	n, _ := strconv.Atoi(name[len(name)-1:])
	switch {
	case strings.HasPrefix(name, "core-"):
		return fmt.Sprintf("http://127.0.0.1:%d/readyz", corePort(n))
	case strings.HasPrefix(name, "cs-"):
		return fmt.Sprintf("http://127.0.0.1:%d/readyz", adminPort(n))
	}
	return ""
}

// waitReady polls the node's /readyz until 200 (stats: until it logs that it counts).
func (c *cluster) waitReady(name string) {
	c.t.Helper()
	p := c.nodes[name]
	u := readyURL(name)
	eventually(c.t, 60*time.Second, name+" ready", func() bool {
		if !p.alive() {
			c.t.Fatalf("%s exited while starting: %v\n%s", name, p.err, tail(p.log(), 40))
		}
		if u == "" {
			return strings.Contains(p.log(), "counting")
		}
		code, _ := httpGet(u, nil)
		return code == http.StatusOK
	})
}

// up starts the standard topology: core-1, core-2 (+ stats in kafka mode), cs-1, cs-2.
func (c *cluster) up() {
	c.t.Helper()
	c.start("core-1")
	c.start("core-2")
	if c.bus == "kafka" {
		c.start("stats")
	}
	c.start("cs-1")
	c.start("cs-2")
	c.waitBalanced(2)
}

// waitBalanced waits until n live cores hold all 16 partitions in their fair share.
func (c *cluster) waitBalanced(n int) {
	c.t.Helper()
	want := map[int][]int{1: {16}, 2: {8, 8}, 3: {5, 5, 6}}[n]
	eventually(c.t, 30*time.Second, fmt.Sprintf("partitions split %v", want), func() bool {
		return fmt.Sprint(partitionCounts(c.t)) == fmt.Sprint(want)
	})
}

// run executes a one-shot zalo command (kafka init/status, poison...) and returns its output.
func (c *cluster) run(timeout time.Duration, args ...string) string {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = env(c.home)
	out, err := cmd.CombinedOutput()
	if err != nil {
		c.t.Fatalf("zalo %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return string(out)
}

// ---- partitions ------------------------------------------------------------------------------

// owner returns partition p's lease value "node|addr|epoch" (or "").
func owner(p int) string {
	v, _ := rdb.Get(context.Background(), "seq:owner:"+strconv.Itoa(p)).Result()
	return v
}

// ownerNode returns the short node name ("core-1") owning p, and its epoch.
func ownerNode(t *testing.T, p int) (string, int64) {
	t.Helper()
	parts := strings.Split(owner(p), "|")
	if len(parts) != 3 {
		return "", 0
	}
	e, _ := strconv.ParseInt(parts[2], 10, 64)
	return strings.TrimPrefix(parts[0], "e2e-"), e
}

// partitionCounts is how many partitions each owner holds, sorted ascending; unowned ones
// count under "".
func partitionCounts(t *testing.T) []int {
	by := map[string]int{}
	for p := range 16 {
		n, _ := ownerNode(t, p)
		by[n]++
	}
	var out []int
	for _, n := range by {
		out = append(out, n)
	}
	sort.Ints(out)
	if by[""] > 0 {
		return append(out, -by[""]) // never equal to a fair split while anything is unowned
	}
	return out
}

// ---- zcli --------------------------------------------------------------------------------------

// zcli is one running zcli, fed through stdin, read line by line from stdout.
type zcli struct {
	t     *testing.T
	name  string
	cmd   *exec.Cmd
	stdin io.WriteCloser
	done  chan struct{}

	mu     sync.Mutex
	lines  []string
	cursor int
	grew   chan struct{}
}

// cli starts zcli as user/device against the given CS nodes ("cs-1", "cs-2"), plus extra flags.
func (c *cluster) cli(user, device string, cs []string, extra ...string) *zcli {
	c.t.Helper()
	addrs := make([]string, len(cs))
	for i, n := range cs {
		k, _ := strconv.Atoi(n[len(n)-1:])
		addrs[i] = fmt.Sprintf("127.0.0.1:%d", csPort(k))
	}
	cmd := exec.Command(bin, append([]string{"cli", "--user", user, "--device", device, "--cs", strings.Join(addrs, ",")}, extra...)...)
	cmd.Env = env(c.home)
	stdin, _ := cmd.StdinPipe()
	stdout, _ := cmd.StdoutPipe()
	cmd.Stderr = cmd.Stdout
	if err := cmd.Start(); err != nil {
		c.t.Fatal(err)
	}
	z := &zcli{t: c.t, name: user + "@" + device, cmd: cmd, stdin: stdin, done: make(chan struct{}), grew: make(chan struct{})}
	go func() {
		sc := bufio.NewScanner(stdout)
		sc.Buffer(make([]byte, 64<<10), 1<<20)
		for sc.Scan() {
			z.mu.Lock()
			z.lines = append(z.lines, sc.Text())
			close(z.grew)
			z.grew = make(chan struct{})
			z.mu.Unlock()
		}
		cmd.Wait()
		close(z.done)
	}()
	c.t.Cleanup(func() {
		if c.t.Failed() {
			c.t.Logf("---- %s output (tail) ----\n%s", z.name, tail(z.all(), 30))
		}
		z.close()
	})
	z.expect(`· connected to e2e-cs-`, 20*time.Second)
	return z
}

// do types one command.
func (z *zcli) do(format string, args ...any) {
	z.t.Helper()
	fmt.Fprintf(z.stdin, format+"\n", args...)
}

// expect waits for a line matching re after the cursor, moves the cursor past it, and returns
// the submatches.
func (z *zcli) expect(re string, timeout time.Duration) []string {
	z.t.Helper()
	rx := regexp.MustCompile(re)
	deadline := time.After(timeout)
	for {
		z.mu.Lock()
		for i := z.cursor; i < len(z.lines); i++ {
			if m := rx.FindStringSubmatch(z.lines[i]); m != nil {
				z.cursor = i + 1
				z.mu.Unlock()
				return m
			}
		}
		grew := z.grew
		z.mu.Unlock()
		select {
		case <-grew:
		case <-deadline:
			z.t.Fatalf("%s: no line matching %q within %s\n%s", z.name, re, timeout, tail(z.all(), 25))
			return nil
		}
	}
}

// expectAll waits until every pattern has matched some line after the cursor, in any order, and
// moves the cursor past the last of those lines. For messages with no order between them, such as
// two conversations on different partitions.
func (z *zcli) expectAll(timeout time.Duration, res ...string) {
	z.t.Helper()
	rxs := make([]*regexp.Regexp, len(res))
	for i, re := range res {
		rxs[i] = regexp.MustCompile(re)
	}
	deadline := time.After(timeout)
	for {
		z.mu.Lock()
		last, missing := -1, ""
		for i, rx := range rxs {
			at := -1
			for k := z.cursor; k < len(z.lines); k++ {
				if rx.MatchString(z.lines[k]) {
					at = k
					break
				}
			}
			if at < 0 {
				missing = res[i]
				break
			}
			last = max(last, at)
		}
		if missing == "" {
			z.cursor = last + 1
			z.mu.Unlock()
			return
		}
		grew := z.grew
		z.mu.Unlock()
		select {
		case <-grew:
		case <-deadline:
			z.t.Fatalf("%s: no line matching %q within %s\n%s", z.name, missing, timeout, tail(z.all(), 25))
			return
		}
	}
}

// never fails if a line matching re shows up within d (from the cursor on).
func (z *zcli) never(re string, d time.Duration) {
	z.t.Helper()
	time.Sleep(d)
	rx := regexp.MustCompile(re)
	z.mu.Lock()
	defer z.mu.Unlock()
	for _, l := range z.lines[z.cursor:] {
		if rx.MatchString(l) {
			z.t.Fatalf("%s: unexpected line %q", z.name, l)
		}
	}
}

// count counts every line so far matching re.
func (z *zcli) count(re string) int {
	rx := regexp.MustCompile(re)
	z.mu.Lock()
	defer z.mu.Unlock()
	n := 0
	for _, l := range z.lines {
		if rx.MatchString(l) {
			n++
		}
	}
	return n
}

// all returns the output so far.
func (z *zcli) all() string {
	z.mu.Lock()
	defer z.mu.Unlock()
	return strings.Join(z.lines, "\n")
}

// quit types quit and waits for zcli to exit.
func (z *zcli) quit() {
	z.t.Helper()
	z.do("quit")
	select {
	case <-z.done:
	case <-time.After(10 * time.Second):
		z.t.Fatalf("%s did not exit after quit", z.name)
	}
}

// close ends zcli however it is doing.
func (z *zcli) close() {
	z.stdin.Close()
	select {
	case <-z.done:
	case <-time.After(5 * time.Second):
		z.cmd.Process.Kill()
		<-z.done
	}
}

// sendOK sends text in conv and returns the seq of its ACK.
func (z *zcli) sendOK(conv int, text string) int64 {
	z.t.Helper()
	z.do("send %d %s", conv, text)
	m := z.expect(fmt.Sprintf(`✓ sent  conv %d #(\d+)`, conv), 30*time.Second)
	n, _ := strconv.ParseInt(m[1], 10, 64)
	return n
}

// ---- small helpers -------------------------------------------------------------------------

// sql runs one statement on the e2e database.
func sql(t *testing.T, q string, args ...any) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, pgURL)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, q, args...); err != nil {
		t.Fatalf("%s: %v", q, err)
	}
}

// queryInts returns the first column of every row as int64.
func queryInts(t *testing.T, q string, args ...any) []int64 {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, pgURL)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	rows, err := conn.Query(ctx, q, args...)
	if err != nil {
		t.Fatal(err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// queryStrings returns the first column of every row as text.
func queryStrings(t *testing.T, q string, args ...any) []string {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, pgURL)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	rows, err := conn.Query(ctx, q, args...)
	if err != nil {
		t.Fatal(err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// dense fails unless xs is exactly 1, 2, …, len(xs).
func dense(t *testing.T, what string, xs []int64) {
	t.Helper()
	for i, x := range xs {
		if x != int64(i+1) {
			t.Fatalf("%s is not 1..%d: position %d holds %d (%v)", what, len(xs), i+1, x, xs)
		}
	}
}

// httpGet does a GET with headers and returns the status and body.
func httpGet(u string, headers map[string]string) (int, string) {
	req, _ := http.NewRequest(http.MethodGet, u, nil)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	cl := &http.Client{Timeout: 3 * time.Second}
	resp, err := cl.Do(req)
	if err != nil {
		return 0, err.Error()
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

// vars reads one numeric expvar from a node's /debug/vars.
func vars(t *testing.T, base, name string) int64 {
	t.Helper()
	code, body := httpGet(base+"/debug/vars", nil)
	if code != http.StatusOK {
		t.Fatalf("%s/debug/vars: %d %s", base, code, body)
	}
	var m map[string]json.RawMessage
	json.Unmarshal([]byte(body), &m)
	n, _ := strconv.ParseInt(string(m[name]), 10, 64)
	return n
}

// compose runs a docker compose command in the repository.
func compose(t *testing.T, args ...string) string {
	t.Helper()
	cmd := exec.Command("docker", append([]string{"compose", "--profile", "kafka"}, args...)...)
	cmd.Dir = root
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("docker compose %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return string(out)
}

// eventually polls cond every 100ms until it holds or timeout passes.
func eventually(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out after %s waiting for: %s", timeout, what)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// tail returns the last n lines of s.
func tail(s string, n int) string {
	lines := strings.Split(strings.TrimRight(s, "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

// coreURL is core N's base URL.
func coreURL(n int) string { return fmt.Sprintf("http://127.0.0.1:%d", corePort(n)) }

// adminURL is CS N's admin base URL.
func adminURL(n int) string { return fmt.Sprintf("http://127.0.0.1:%d", adminPort(n)) }

// syscallSTOP and syscallCONT freeze and thaw a node, like `demo.sh freeze|thaw`.
const (
	syscallSTOP = syscall.SIGSTOP
	syscallCONT = syscall.SIGCONT
)

// redisZ builds a sorted-set member.
func redisZ(score int64, member string) redis.Z {
	return redis.Z{Score: float64(score), Member: member}
}
