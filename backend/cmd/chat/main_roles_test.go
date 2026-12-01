package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/tlsx"
	"github.com/huydang/backend/internal/testenv"
)

// TestRunMigrate: `chat migrate` creates the schema and the seed conversations, says so, and
// can be run again on a database that already has them (a second `demo.sh up` must not fail).
func TestRunMigrate(t *testing.T) {
	isolateEnv(t)
	out := captureStdout(t)
	for i := range 2 {
		if err := runMigrate(context.Background()); err != nil {
			t.Fatalf("run %d: %v", i+1, err)
		}
	}
	if got := strings.Count(out.String(), "migrated: conv 1 = alice,bob · conv 2 = alice,bob,carol"); got != 2 {
		t.Fatalf("stdout = %q, want the migrated line twice", out.String())
	}
	st, err := postgres.Open(context.Background(), os.Getenv("CHAT_PG"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if m, _ := st.Members(context.Background(), 2); len(m) != 3 {
		t.Fatalf("conv 2 members = %v, want alice, bob, carol seeded", m)
	}
}

// TestRunMigrateUnreachable: with Postgres down, migrate fails with an error instead of
// printing "migrated" (the demo script relies on the exit status to stop early).
func TestRunMigrateUnreachable(t *testing.T) {
	t.Setenv("CHAT_PG", "postgres://chat:chat@127.0.0.1:1/chat?connect_timeout=1")
	out := captureStdout(t)
	if err := runMigrate(context.Background()); err == nil {
		t.Fatal("runMigrate succeeded against a closed port")
	}
	if strings.Contains(out.String(), "migrated") {
		t.Fatalf("printed %q despite failing", out.String())
	}
}

// helloCore is a stub core for CS-only tests: it answers just the CS's POST /hello (a device that
// never sent anything, at pts 0), which HELLO_OK needs since v5 (spec §10 F3; a CS with no core
// refuses HELLO with retry). One per test process, never closed.
var (
	helloCoreOnce sync.Once
	helloCore     *httptest.Server
)

func helloCoreURL() string {
	helloCoreOnce.Do(func() {
		helloCore = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/hello" {
				http.NotFound(w, r)
				return
			}
			w.Write([]byte(`{"pts":0}`))
		}))
	})
	return helloCore.URL
}

// csArgs returns runCS arguments for a node on free loopback ports, and its client and admin
// addresses.
func csArgs(node string, extra ...string) (args []string, addr, admin string) {
	addr = "127.0.0.1:" + freePortStr()
	admin = "127.0.0.1:" + freePortStr()
	args = append([]string{"--node", node, "--listen", addr, "--admin", admin, "--core", helloCoreURL(),
		"--drain-delay", "100ms"}, extra...)
	return
}

func freePortStr() string {
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	defer ln.Close()
	return fmt.Sprint(ln.Addr().(*net.TCPAddr).Port)
}

// helloOK dials a CS (over TLS when conf is non-nil), sends HELLO and returns the node named in
// HELLO_OK.
func helloOK(t *testing.T, addr string, conf *tls.Config) string {
	t.Helper()
	var conn net.Conn
	var err error
	if conf != nil {
		conn, err = tls.Dial("tcp", addr, conf)
	} else {
		conn, err = net.Dial("tcp", addr)
	}
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	proto.WriteFrame(conn, proto.Hello, proto.HelloMsg{V: proto.ProtocolVersion, User: "alice", Device: "phone"})
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	typ, body, err := proto.ReadFrame(conn)
	if err != nil || typ != proto.HelloOK {
		t.Fatalf("HELLO answer = %v, %v; want HELLO_OK", typ, err)
	}
	var ok proto.HelloOKMsg
	json.Unmarshal(body, &ok)
	return ok.Node
}

// TestRunCSServesAndStops: `chat cs` listens for client sockets and on its --admin port, answers
// HELLO with HELLO_OK naming its node, reports ready once subscribed, and on SIGTERM (ctx
// cancelled) drains and returns nil, after which the socket port is closed.
func TestRunCSServesAndStops(t *testing.T) {
	isolateEnv(t)
	args, addr, admin := csArgs("cs-run")
	stop := startRole(t, "runCS", func(ctx context.Context) error { return runCS(ctx, args) })
	testenv.Eventually(t, 10*time.Second, "cs /readyz", func() bool {
		code, _ := httpGet("http://" + admin + "/readyz")
		return code == 200
	})
	if code, body := httpGet("http://" + admin + "/healthz"); code != 200 || !strings.Contains(body, "true") {
		t.Fatalf("/healthz = %d %q", code, body)
	}
	if node := helloOK(t, addr, nil); node != "cs-run" {
		t.Fatalf("HELLO_OK node = %q, want cs-run", node)
	}
	stop()
	if c, err := net.DialTimeout("tcp", addr, time.Second); err == nil {
		c.Close()
		t.Fatal("the CS socket still accepts after shutdown")
	}
}

// TestRunCSRefusesDuplicateNode (ZL-M6 startup guard): two CSs with the same --node would share
// one cs:<node> channel and steal each other's DELIVERs, so the second must refuse to start.
func TestRunCSRefusesDuplicateNode(t *testing.T) {
	isolateEnv(t)
	args, _, admin := csArgs("cs-dup")
	startRole(t, "first runCS", func(ctx context.Context) error { return runCS(ctx, args) })
	testenv.Eventually(t, 10*time.Second, "first cs ready", func() bool {
		code, _ := httpGet("http://" + admin + "/readyz")
		return code == 200
	})
	args2, _, _ := csArgs("cs-dup")
	err := runCS(context.Background(), args2)
	if err == nil || !strings.Contains(err.Error(), "already uses node name") {
		t.Fatalf("second runCS = %v, want the duplicate-node refusal", err)
	}
}

// TestRunCSListenFailures: a port that is taken, or a --tls-cert that doesn't exist, makes
// runCS return an error at startup instead of serving plaintext or hanging.
func TestRunCSListenFailures(t *testing.T) {
	isolateEnv(t)
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	if err := runCS(context.Background(), []string{"--node", "cs-busy", "--listen", busy.Addr().String(), "--drain-delay", "1ms"}); err == nil {
		t.Error("runCS listened on a port that is already taken")
	}
	missing := filepath.Join(t.TempDir(), "nope.pem")
	err = runCS(context.Background(), []string{"--node", "cs-badtls", "--listen", "127.0.0.1:" + freePortStr(),
		"--tls-cert", missing, "--tls-key", missing, "--drain-delay", "1ms"})
	if err == nil {
		t.Error("runCS started with a missing TLS certificate")
	}
}

// TestRunCSOverTLS (ZL-M8): with --tls-cert from `chat cert`, the client port speaks TLS 1.3;
// a client trusting that certificate gets HELLO_OK, and a plaintext client gets nothing.
func TestRunCSOverTLS(t *testing.T) {
	isolateEnv(t)
	dir := t.TempDir()
	captureStdout(t)
	if err := runCert([]string{"--out", dir}); err != nil {
		t.Fatal(err)
	}
	args, addr, admin := csArgs("cs-tls", "--tls-cert", filepath.Join(dir, "cert.pem"), "--tls-key", filepath.Join(dir, "key.pem"))
	startRole(t, "runCS", func(ctx context.Context) error { return runCS(ctx, args) })
	testenv.Eventually(t, 10*time.Second, "cs /readyz", func() bool {
		code, _ := httpGet("http://" + admin + "/readyz")
		return code == 200
	})
	conf, err := tlsx.ClientConfig(filepath.Join(dir, "cert.pem"))
	if err != nil {
		t.Fatal(err)
	}
	if node := helloOK(t, addr, conf); node != "cs-tls" {
		t.Fatalf("HELLO_OK node = %q", node)
	}
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	proto.WriteFrame(conn, proto.Hello, proto.HelloMsg{V: proto.ProtocolVersion, User: "alice", Device: "phone"})
	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if typ, _, err := proto.ReadFrame(conn); err == nil && typ == proto.HelloOK {
		t.Fatal("a plaintext HELLO was answered by a TLS-only CS")
	}
}

// startCluster runs one core and one CS in-process and returns the CS address.
func startCluster(t *testing.T, tag string) string {
	t.Helper()
	isolateEnv(t)
	if err := runMigrate(context.Background()); err != nil {
		t.Fatal(err)
	}
	corePort := freePortStr()
	core := []string{"--node", "core-" + tag, "--listen", "127.0.0.1:" + corePort, "--media-dir", t.TempDir(), "--drain-delay", "100ms"}
	startRole(t, "runCore", func(ctx context.Context) error { return runCore(ctx, core) })
	testenv.Eventually(t, 15*time.Second, "core ready", func() bool {
		code, _ := httpGet("http://127.0.0.1:" + corePort + "/readyz")
		return code == 200
	})
	args, addr, admin := csArgs("cs-"+tag, "--core", "http://127.0.0.1:"+corePort)
	startRole(t, "runCS", func(ctx context.Context) error { return runCS(ctx, args) })
	testenv.Eventually(t, 10*time.Second, "cs ready", func() bool {
		code, _ := httpGet("http://" + admin + "/readyz")
		return code == 200
	})
	return addr
}

// TestRunLoadValidatesSteps: a malformed or non-positive --steps entry is refused before any
// socket opens, naming the bad value (a typo must not turn into a zero-rate "pass").
func TestRunLoadValidatesSteps(t *testing.T) {
	for _, steps := range []string{"50,abc", "0", "-5", ""} {
		err := runLoad(context.Background(), []string{"--steps", steps})
		if err == nil || !strings.Contains(err.Error(), "bad --steps value") {
			t.Errorf("--steps %q: err = %v, want a bad --steps error", steps, err)
		}
	}
}

// TestRunLoadAgainstRealCluster: one short step against a live core and CS passes the
// correctness check, prints the report, and writes the JSON report to --out. A run that lost
// or left unACKed messages would return the "see the correctness line" error instead.
func TestRunLoadAgainstRealCluster(t *testing.T) {
	cs := startCluster(t, "load")
	out := captureStdout(t)
	report := filepath.Join(t.TempDir(), "sub", "load.json")
	err := runLoad(context.Background(), []string{"--cs", cs, "--steps", "20", "--step", "1s", "--drain", "5s",
		"--machine=false", "--out", report})
	if err != nil {
		t.Fatalf("runLoad: %v\n%s", err, out.String())
	}
	if !strings.Contains(out.String(), "report: "+report) {
		t.Fatalf("stdout lacks the report path:\n%s", out.String())
	}
	b, err := os.ReadFile(report)
	if err != nil {
		t.Fatal(err)
	}
	var rep struct{ Check struct{ OK bool } }
	if err := json.Unmarshal(b, &rep); err != nil || !rep.Check.OK {
		t.Fatalf("report = %s (%v), want check.ok", b, err)
	}
}

// TestRunLoadNoCluster: when no CS answers, the run fails at connect instead of reporting an
// empty pass.
func TestRunLoadNoCluster(t *testing.T) {
	isolateEnv(t)
	captureStdout(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := runLoad(ctx, []string{"--cs", "127.0.0.1:1", "--steps", "10", "--step", "1s", "--machine=false", "--out", filepath.Join(t.TempDir(), "x.json")})
	if err == nil {
		t.Fatal("runLoad passed with no CS running")
	}
}

// TestRunCLISendsThroughTheCluster: `chat cli` reads commands from stdin, sends through the CS,
// core and Postgres, prints the delivery, and exits cleanly on `quit`. The saved state file
// lands under $HOME/.backend/<user>-<device>.json.
func TestRunCLISendsThroughTheCluster(t *testing.T) {
	cs := startCluster(t, "cli")
	home := t.TempDir()
	t.Setenv("HOME", home)
	out := captureStdout(t)
	r, w, _ := os.Pipe()
	oldIn := os.Stdin
	os.Stdin = r
	defer func() { os.Stdin = oldIn; r.Close() }()
	done := make(chan error, 1)
	go func() {
		done <- runCLI(context.Background(), []string{"--user", "alice", "--device", "phone", "--cs", cs})
	}()
	fmt.Fprintln(w, "send 1 hello from the cli test")
	testenv.Eventually(t, 10*time.Second, "the message to be committed", func() bool {
		st, err := postgres.Open(context.Background(), os.Getenv("CHAT_PG"))
		if err != nil {
			return false
		}
		defer st.Close()
		msgs, err := postgres.NewMessages(st).Range(context.Background(), 1, 0, 10)
		return err == nil && len(msgs) == 1 && msgs[0].Body == "hello from the cli test"
	})
	fmt.Fprintln(w, "quit")
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("runCLI did not return after quit")
	}
	if !strings.Contains(out.String(), "zcli alice/phone") {
		t.Fatalf("stdout = %q, want the zcli banner", out.String())
	}
	if _, err := os.Stat(filepath.Join(home, ".backend", "alice-phone.json")); err != nil {
		t.Fatalf("state file not saved: %v", err)
	}
}

// TestRunCLIBadTLSCA: --tls-ca pointing at a missing file is an error before the client starts,
// not a silent fall-back to plaintext.
func TestRunCLIBadTLSCA(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	err := runCLI(context.Background(), []string{"--tls-ca", filepath.Join(t.TempDir(), "missing.pem")})
	if err == nil {
		t.Fatal("runCLI accepted a missing --tls-ca file")
	}
}

// TestCorePoolDefaultFitsAThousandUsers (found by `chat sim`): with pgx's default pool
// (max(4, NumCPU) = 8 on the lab laptop) a third of all acquires waited for a connection at 1000
// users while Postgres sat at 34% CPU, and SEND p99 hit 500ms inside the core. A core started
// without --pg-max-conns must get corePoolDefault connections, not the library's guess.
func TestCorePoolDefaultFitsAThousandUsers(t *testing.T) {
	isolateEnv(t)
	port := freePortStr()
	startRole(t, "runCore", func(ctx context.Context) error {
		return runCore(ctx, []string{"--node", "core-pool", "--listen", "127.0.0.1:" + port, "--media-dir", t.TempDir(), "--drain-delay", "100ms"})
	})
	var vars struct {
		Pool struct {
			Max int `json:"max"`
		} `json:"pg_pool"`
	}
	testenv.Eventually(t, 15*time.Second, "core /debug/vars", func() bool {
		code, body := httpGet("http://127.0.0.1:" + port + "/debug/vars")
		return code == 200 && json.Unmarshal([]byte(body), &vars) == nil && vars.Pool.Max > 0
	})
	if vars.Pool.Max != corePoolDefault {
		t.Fatalf("pool max = %d, want corePoolDefault (%d)", vars.Pool.Max, corePoolDefault)
	}
}
