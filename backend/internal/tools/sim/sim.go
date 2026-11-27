package sim

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
)

// phase is one stretch of the simulated day. Rates are per online user.
type phase struct {
	Name string    `json:"name"`
	From time.Time `json:"from"`
	To   time.Time `json:"to"`
	Rate float64   `json:"rate_per_user"`
}

// runner is one simulation's shared state.
type runner struct {
	cfg    Config
	g      *graph
	users  []*user // nil for DeskFlow's users
	phases []phase
	end    time.Time // no sends after this
	rec    *recorder

	mu       sync.Mutex
	counts   map[string]int64
	errCodes map[string]int64
	errs     []string
	acked    map[int64]map[int64]int // conv → seq → sender, for every ACK
	reads    map[readKey]time.Time   // a READ sent, waiting for the senders' RECEIPTs
	recalls  map[[2]int64]time.Time  // (conv, recalled seq) → when the recall was due
	nodes    map[string]int64        // sessions per CS node
	chaosLog []string

	sending atomic.Bool
}

type readKey struct {
	conv int64
	user string
	seq  int64
}

// Run seeds the graph, runs the day, drains, checks, and returns the report. The report's OK is
// the overall verdict; err is only for a run that couldn't happen at all.
func Run(ctx context.Context, cfg Config) (*Report, error) {
	cfg = cfg.withDefaults()
	started := time.Now()
	run := fmt.Sprintf("%x", started.Unix()%0xfffff)
	r := &runner{cfg: cfg, g: buildGraph(cfg.Users, cfg.Seed, newBase(started), run), rec: newRecorder(),
		counts: map[string]int64{}, errCodes: map[string]int64{}, acked: map[int64]map[int64]int{},
		reads: map[readKey]time.Time{}, recalls: map[[2]int64]time.Time{}, nodes: map[string]int64{}}
	rep := &Report{Started: started, Run: run, Graph: r.g.stats(), Config: cfg.public()}

	if err := r.g.seed(ctx, cfg.PG); err != nil {
		return nil, fmt.Errorf("seed: %w", err)
	}
	fmt.Fprintf(cfg.Log, "sim %s: %d users (%d DeskFlow), %d 1-1 chats, %d groups (biggest %d), conv %d..\n",
		run, cfg.Users, cfg.DeskFlow, rep.Graph.OneToOne, rep.Graph.Groups, rep.Graph.BigGroup, r.g.base)

	logs := markLogs(cfg.Logs)
	varsBefore := scrapeAll(ctx, append(append([]string{}, cfg.Admin...), cfg.Cores...))

	t0 := time.Now().Add(2 * time.Second)
	at := t0
	for _, p := range []phase{{"login", at, at.Add(cfg.Ramp), 0}, {"steady", time.Time{}, time.Time{}, cfg.SteadyRate},
		{"peak", time.Time{}, time.Time{}, cfg.PeakRate}, {"cooldown", time.Time{}, time.Time{}, cfg.SteadyRate}} {
		d := map[string]time.Duration{"login": cfg.Ramp, "steady": cfg.Steady, "peak": cfg.Peak, "cooldown": cfg.Cooldown}[p.Name]
		p.From, p.To = at, at.Add(d)
		at = p.To
		r.phases = append(r.phases, p)
	}
	r.end = at
	r.sending.Store(true)

	var deskflow *exec.Cmd
	var deskflowOut *os.File
	reportPath := ""
	if cfg.DeskFlow > 0 {
		var err error
		deskflow, deskflowOut, reportPath, err = r.startDeskFlow(ctx)
		if err != nil {
			return nil, fmt.Errorf("deskflow: %w", err)
		}
	}

	runCtx, stop := context.WithCancel(ctx)
	defer stop()
	r.users = make([]*user, cfg.Users)
	order := rand.New(rand.NewPCG(uint64(cfg.Seed), 7)).Perm(cfg.Users)
	for k, i := range order {
		if i < cfg.DeskFlow {
			continue
		}
		u := newUser(r, i)
		r.users[i] = u
		go u.life(runCtx)
		go u.actions(runCtx)
		login := t0.Add(time.Duration(float64(cfg.Ramp) * float64(k) / float64(cfg.Users)))
		time.AfterFunc(time.Until(login), func() { u.setOnline(true) })
	}

	go r.progress(runCtx)
	go r.churn(runCtx)
	storm := r.phases[2].From.Add(cfg.Peak / 2)
	time.AfterFunc(time.Until(storm), func() { r.storm(runCtx) })
	for _, ev := range cfg.Chaos {
		time.AfterFunc(time.Until(r.phases[2].From.Add(ev.At)), func() { r.chaos(runCtx, ev) })
	}
	machine := make(chan []string, 1)
	time.AfterFunc(time.Until(r.phases[2].From.Add(cfg.Peak/3)), func() { machine <- sampleMachine(runCtx, cfg.ChatDir) })

	sleep(ctx, time.Until(r.end))
	r.sending.Store(false)
	fmt.Fprintf(cfg.Log, "sim: sending stopped, everyone back online, draining (max %s)\n", cfg.Drain)
	for _, u := range r.users {
		if u != nil {
			u.setOnline(true)
		}
	}
	r.drain(ctx)

	rep.Phases = r.phases
	rep.Check = r.check(ctx)
	select {
	case rep.Machine = <-machine:
	default:
	}
	rep.Latency = r.rec.summaries()
	r.mu.Lock()
	rep.Counts, rep.ErrorCodes, rep.Errors, rep.Nodes, rep.Chaos = r.counts, r.errCodes, r.errs, r.nodes, r.chaosLog
	r.mu.Unlock()
	rep.Vars = diffVars(varsBefore, scrapeAll(ctx, append(append([]string{}, cfg.Admin...), cfg.Cores...)))
	rep.Logs = auditLogs(logs)
	stop()

	if deskflow != nil {
		rep.DeskFlow = r.waitDeskFlow(deskflow, deskflowOut, reportPath)
	}
	rep.SLOs = judge(cfg, rep)
	rep.OK = true
	for _, s := range rep.SLOs {
		rep.OK = rep.OK && s.Pass
	}
	rep.Duration = time.Since(started)
	return rep, nil
}

// phaseAt names the phase t falls in ("after" once sending stopped).
func (r *runner) phaseAt(t time.Time) string {
	for _, p := range r.phases {
		if t.Before(p.To) {
			return p.Name
		}
	}
	return "after"
}

func (r *runner) phase() string { return r.phaseAt(time.Now()) }

// rate is the per-user send rate now: 0 outside the sending phases, -1 once the day is over.
func (r *runner) rate() float64 {
	if !r.sending.Load() {
		return -1
	}
	now := time.Now()
	for _, p := range r.phases {
		if now.Before(p.To) {
			if now.Before(p.From) {
				return 0
			}
			return p.Rate
		}
	}
	return -1
}

func (r *runner) count(name string, n int64) {
	r.mu.Lock()
	r.counts[name] += n
	r.mu.Unlock()
}

func (r *runner) countErr(code string) {
	r.mu.Lock()
	r.errCodes[code]++
	r.mu.Unlock()
}

// errorf keeps the first few unexpected failures verbatim: the report should say what broke,
// not only how often.
func (r *runner) errorf(format string, a ...any) {
	r.mu.Lock()
	if len(r.errs) < 50 {
		r.errs = append(r.errs, fmt.Sprintf(format, a...))
	}
	r.mu.Unlock()
}

func (r *runner) nodeOf(node string) {
	r.mu.Lock()
	r.nodes[node]++
	r.mu.Unlock()
}

func (r *runner) recordAck(conv, seq int64, from int) {
	r.mu.Lock()
	if r.acked[conv] == nil {
		r.acked[conv] = map[int64]int{}
	}
	r.acked[conv][seq] = from
	r.mu.Unlock()
}

func (r *runner) noteRead(conv int64, user string, seq int64, at time.Time) {
	r.mu.Lock()
	r.reads[readKey{conv, user, seq}] = at
	r.mu.Unlock()
}

func (r *runner) readSent(conv int64, user string, seq int64) (time.Time, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	t, ok := r.reads[readKey{conv, user, seq}]
	return t, ok
}

func (r *runner) noteRecall(conv, seq int64, due time.Time) {
	r.mu.Lock()
	r.recalls[[2]int64{conv, seq}] = due
	r.mu.Unlock()
}

func (r *runner) recallDue(conv, seq int64) (time.Time, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	t, ok := r.recalls[[2]int64{conv, seq}]
	return t, ok
}

// churn takes people offline at ChurnPerMin and brings each back after a random spell, like
// phones locking and apps being reopened all day long.
func (r *runner) churn(ctx context.Context) {
	rng := rand.New(rand.NewPCG(uint64(r.cfg.Seed), 99))
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		if r.rate() <= 0 {
			if r.rate() < 0 {
				return
			}
			continue
		}
		for _, u := range r.users {
			if u == nil || !u.online() || rng.Float64() >= r.cfg.ChurnPerMin/60 {
				continue
			}
			away := r.cfg.OfflineMin + time.Duration(rng.Int64N(int64(r.cfg.OfflineMax-r.cfg.OfflineMin)+1))
			if time.Now().Add(away).After(r.end) {
				continue
			}
			r.count("went_offline", 1)
			u.setOnline(false)
			time.AfterFunc(away, func() { u.setOnline(true) })
		}
	}
}

// storm drops StormShare of all sockets in the same instant, mid-peak: what a CS crash, a Wi-Fi
// outage in an office, or a mobile network handover at a train station does. They all
// reconnect within a second and catch up.
func (r *runner) storm(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}
	rng := rand.New(rand.NewPCG(uint64(r.cfg.Seed), 42))
	n := 0
	for _, u := range r.users {
		if u != nil && u.online() && rng.Float64() < r.cfg.StormShare {
			u.mu.Lock()
			u.stormed = true
			u.mu.Unlock()
			u.drop()
			n++
		}
	}
	r.count("storm_dropped", int64(n))
	fmt.Fprintf(r.cfg.Log, "sim: reconnect storm: dropped %d sockets at once\n", n)
}

// chaos causes one failure through scripts/demo.sh, the same tool a person uses for the demos,
// and records it so the report shows what was broken and when.
func (r *runner) chaos(ctx context.Context, ev ChaosEvent) {
	if ctx.Err() != nil {
		return
	}
	cmd := exec.CommandContext(ctx, filepath.Join(r.cfg.ChatDir, "scripts", "demo.sh"), ev.Args...)
	cmd.Dir = r.cfg.ChatDir
	out, err := cmd.CombinedOutput()
	line := fmt.Sprintf("%s chaos: demo.sh %s → %s", r.phase(), strings.Join(ev.Args, " "), strings.TrimSpace(string(out)))
	if err != nil {
		line += " (" + err.Error() + ")"
	}
	fmt.Fprintln(r.cfg.Log, "sim:", line)
	r.mu.Lock()
	r.chaosLog = append(r.chaosLog, line)
	if err != nil {
		// A failure that wasn't caused proves nothing: the first chaos run "passed" while
		// every kill hit a stale pid file and the nodes kept serving.
		r.counts["chaos_failed"]++
	}
	r.mu.Unlock()
}

// progress prints one line every 10s so a long run shows where it is.
func (r *runner) progress(ctx context.Context) {
	t := time.NewTicker(10 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		online := 0
		for _, u := range r.users {
			if u != nil && u.online() {
				online++
			}
		}
		r.mu.Lock()
		sent, failed, dup := r.counts["sent"], r.counts["send_failed"], r.counts["duplicates"]
		r.mu.Unlock()
		ack := r.rec.quick("ack", r.phase())
		dl := r.rec.quick("deliver", r.phase())
		fmt.Fprintf(r.cfg.Log, "sim %-8s online %4d  sent %6d  failed %d  dup %d  ack p99 %s  deliver p99 %s\n",
			r.phase(), online, sent, failed, dup, ms(ack), ms(dl))
	}
}

// drain waits for every send to be ACKed, every catch-up and history read to finish, and deliveries to
// stop arriving, or for Drain to run out.
func (r *runner) drain(ctx context.Context) {
	deadline := time.Now().Add(r.cfg.Drain)
	quietSince, last := time.Now(), int64(-1)
	for time.Now().Before(deadline) && ctx.Err() == nil {
		busy := 0
		for _, u := range r.users {
			if u == nil {
				continue
			}
			u.mu.Lock()
			if len(u.pending) > 0 || u.catchup != nil || u.session.IsZero() {
				busy++
			}
			for _, s := range u.syncing {
				if s {
					busy++
				}
			}
			u.mu.Unlock()
		}
		total := r.rec.count("deliver") + r.rec.count("catchup")
		if total != last {
			last, quietSince = total, time.Now()
		}
		if busy == 0 && time.Since(quietSince) > 3*time.Second {
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// Check is the correctness half: what the Log holds against what every device ended up with.
type Check struct {
	LogRows        int64    `json:"log_rows"`         // messages the run's conversations hold
	Acked          int64    `json:"acked"`            // distinct messages the cluster ACKed to Go users
	AckedNotInLog  int64    `json:"acked_not_in_log"` // an ACK that isn't durable: the worst bug there is
	Unacked        int64    `json:"unacked"`          // sends still waiting after the drain
	Owed           int64    `json:"owed"`             // (device, message) pairs every Go device should have
	MissingAtDrain int64    `json:"missing_at_drain"` // online after the drain and still missing a message
	Lost           int64    `json:"lost"`             // still missing after one more history read: the client can't get it at all
	Sample         []string `json:"missing_sample,omitempty"`
	OutboxLeft     int64    `json:"outbox_left"`
	OK             bool     `json:"ok"`
}

func (r *runner) check(ctx context.Context) Check {
	var c Check
	// Copy the ACKs BEFORE reading the Log: an ACK copied first was committed before the query,
	// so it must be in the result. Reading the Log first raced sends still being resent, and an
	// ACK landing between the two reads looked like a non-durable ACK.
	acked := map[[2]int64]bool{}
	r.mu.Lock()
	for cv, seqs := range r.acked {
		for s := range seqs {
			acked[[2]int64{cv, s}] = true
		}
	}
	r.mu.Unlock()
	c.Acked = int64(len(acked))
	server := map[int64][]int64{}
	conn, err := pgx.Connect(ctx, r.cfg.PG)
	if err != nil {
		c.LogRows = -1
		return c
	}
	defer conn.Close(ctx)
	end := r.g.base + int64(len(r.g.convs))
	rows, err := conn.Query(ctx, `SELECT conv_id, server_id FROM messages WHERE conv_id >= $1 AND conv_id < $2`, r.g.base, end)
	if err == nil {
		for rows.Next() {
			var cv, seq int64
			if rows.Scan(&cv, &seq) == nil {
				server[cv] = append(server[cv], seq)
				c.LogRows++
			}
		}
		rows.Close()
	}
	conn.QueryRow(ctx, `SELECT count(*) FROM outbox WHERE conv_id >= $1 AND conv_id < $2`, r.g.base, end).Scan(&c.OutboxLeft)
	inLog := map[[2]int64]bool{}
	for cv, seqs := range server {
		for _, s := range seqs {
			inLog[[2]int64{cv, s}] = true
		}
	}
	for k := range acked {
		if !inLog[k] {
			c.AckedNotInLog++
		}
	}

	missing := func() (n int64, sample []string, convs map[*user][]int64) {
		convs = map[*user][]int64{}
		for _, u := range r.users {
			if u == nil {
				continue
			}
			u.mu.Lock()
			for _, cv := range u.convs {
				for _, s := range server[cv] {
					if !u.got[cv][s] && s > u.cursor[cv] {
						n++
						if len(sample) < 20 {
							sample = append(sample, fmt.Sprintf("%s conv %d seq %d (cursor %d)", u.name, cv, s, u.cursor[cv]))
						}
						if l := convs[u]; len(l) == 0 || l[len(l)-1] != cv {
							convs[u] = append(convs[u], cv)
						}
					}
				}
			}
			c.Unacked += int64(len(u.pending))
			u.mu.Unlock()
		}
		return
	}
	for _, u := range r.users {
		if u == nil {
			continue
		}
		u.mu.Lock()
		for _, cv := range u.convs {
			c.Owed += int64(len(server[cv]))
		}
		u.mu.Unlock()
	}
	var convs map[*user][]int64
	c.MissingAtDrain, c.Sample, convs = missing()
	if c.MissingAtDrain > 0 {
		for u, cs := range convs {
			for _, cv := range cs {
				u.requestSync(cv)
			}
		}
		time.Sleep(5 * time.Second)
		c.Unacked = 0
		c.Lost, _, _ = missing()
	}
	c.OK = c.AckedNotInLog == 0 && c.Unacked == 0 && c.MissingAtDrain == 0 && c.Lost == 0 && c.LogRows > 0
	return c
}

// --- DeskFlow ------------------------------------------------------------------------------

// manifest is what DeskFlow's fleet lab reads: who it plays, where to connect, and the schedule.
type manifest struct {
	Run           string          `json:"run"`
	CS            []string        `json:"cs"`
	PGDB          string          `json:"pg_db"`
	ChatDir       string          `json:"chat_dir"`
	Phases        []manifestPhase `json:"phases"`
	VerifyAfterMs int64           `json:"verify_after_ms"`
	DeskFlow      []manifestUser  `json:"deskflow"`
}

type manifestPhase struct {
	Name   string  `json:"name"`
	FromMs int64   `json:"from_ms"`
	ToMs   int64   `json:"to_ms"`
	Rate   float64 `json:"rate_per_user"`
}

type manifestUser struct {
	User  string  `json:"user"`
	Convs []int64 `json:"convs"`
}

func (r *runner) startDeskFlow(ctx context.Context) (*exec.Cmd, *os.File, string, error) {
	if r.cfg.DeskFlowDir == "" {
		return nil, nil, "", fmt.Errorf("--deskflow needs --deskflow-dir")
	}
	chat, _ := filepath.Abs(r.cfg.ChatDir)
	m := manifest{Run: r.g.run, CS: r.cfg.CS, PGDB: r.cfg.PGDatabase, ChatDir: chat,
		VerifyAfterMs: r.end.Add(20 * time.Second).UnixMilli()}
	for _, p := range r.phases {
		m.Phases = append(m.Phases, manifestPhase{p.Name, p.From.UnixMilli(), p.To.UnixMilli(), p.Rate})
	}
	for i := range r.cfg.DeskFlow {
		mu := manifestUser{User: r.g.user(i)}
		for _, k := range r.g.byUser[i] {
			mu.Convs = append(mu.Convs, r.g.convs[k].ID)
		}
		m.DeskFlow = append(m.DeskFlow, mu)
	}
	path := r.cfg.Manifest
	if path == "" {
		path = filepath.Join(chat, ".run", "sim-"+r.g.run+"-manifest.json")
	}
	b, _ := json.MarshalIndent(m, "", "  ")
	if err := os.WriteFile(path, b, 0o644); err != nil {
		return nil, nil, "", err
	}
	out, err := os.Create(strings.TrimSuffix(path, "-manifest.json") + "-deskflow.log")
	if err != nil {
		return nil, nil, "", err
	}
	report := strings.TrimSuffix(path, "-manifest.json") + "-deskflow.json"
	cmd := exec.CommandContext(ctx, "pnpm", "exec", "vitest", "run", "--config", "vitest.lab.config.ts", "tests/lab/chat-fleet.lab.ts")
	cmd.Dir = r.cfg.DeskFlowDir
	cmd.Env = append(os.Environ(), "CHAT_SIM_MANIFEST="+path, "CHAT_SIM_DESKFLOW_REPORT="+report)
	cmd.Stdout, cmd.Stderr = out, out
	if err := cmd.Start(); err != nil {
		out.Close()
		return nil, nil, "", err
	}
	fmt.Fprintf(r.cfg.Log, "sim: DeskFlow fleet of %d started (log %s)\n", r.cfg.DeskFlow, out.Name())
	return cmd, out, report, nil
}

// DeskFlowReport is what the fleet lab measured, as it wrote it.
type DeskFlowReport struct {
	Ran      bool            `json:"ran"`
	ExitErr  string          `json:"exit_error,omitempty"`
	Raw      json.RawMessage `json:"report,omitempty"`
	OK       bool            `json:"ok"`
	AckP99   float64         `json:"ack_p99_ms"`
	DelivP99 float64         `json:"deliver_p99_ms"`
	Missing  int64           `json:"missing"`
}

func (r *runner) waitDeskFlow(cmd *exec.Cmd, out *os.File, path string) *DeskFlowReport {
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	var err error
	select {
	case err = <-done:
	case <-time.After(4 * time.Minute):
		cmd.Process.Kill()
		err = fmt.Errorf("DeskFlow fleet still running 4 minutes after the drain")
	}
	out.Close()
	d := &DeskFlowReport{Ran: true}
	if err != nil {
		d.ExitErr = err.Error()
	}
	b, rerr := os.ReadFile(path)
	if rerr != nil {
		d.ExitErr = strings.TrimSpace(d.ExitErr + " no report: " + rerr.Error())
		return d
	}
	d.Raw = b
	var parsed struct {
		OK                 bool   `json:"ok"`
		Sends              *int64 `json:"sends"`
		Unacked            *int64 `json:"unacked"`
		AckSamplesComplete bool   `json:"ack_samples_complete"`
		Ack                struct {
			N   *int64  `json:"n"`
			P99 float64 `json:"p99_ms"`
		} `json:"ack"`
		Deliver struct {
			P99 float64 `json:"p99_ms"`
		} `json:"deliver"`
		History struct {
			Missing int64 `json:"missing"`
		} `json:"history"`
	}
	if jerr := json.Unmarshal(b, &parsed); jerr != nil {
		d.ExitErr = strings.TrimSpace(d.ExitErr + " invalid report: " + jerr.Error())
		return d
	}
	if parsed.Sends == nil || parsed.Unacked == nil || parsed.Ack.N == nil ||
		*parsed.Sends <= 0 || *parsed.Unacked != 0 || *parsed.Ack.N != *parsed.Sends || !parsed.AckSamplesComplete {
		d.ExitErr = strings.TrimSpace(d.ExitErr + " incomplete DeskFlow ACK sample population")
		return d
	}
	d.OK, d.AckP99, d.DelivP99, d.Missing = parsed.OK && err == nil, parsed.Ack.P99, parsed.Deliver.P99, parsed.History.Missing
	return d
}

// --- latencies -----------------------------------------------------------------------------

// recorder keeps every latency sample by metric and phase. Percentiles are exact (a sort): a run
// holds at most a few hundred thousand samples.
type recorder struct {
	mu sync.Mutex
	m  map[string]map[string][]time.Duration
}

func newRecorder() *recorder { return &recorder{m: map[string]map[string][]time.Duration{}} }

func (rc *recorder) add(metric, phase string, d time.Duration) {
	rc.mu.Lock()
	if rc.m[metric] == nil {
		rc.m[metric] = map[string][]time.Duration{}
	}
	rc.m[metric][phase] = append(rc.m[metric][phase], d)
	rc.mu.Unlock()
}

func (rc *recorder) count(metric string) int64 {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	var n int64
	for _, xs := range rc.m[metric] {
		n += int64(len(xs))
	}
	return n
}

// quick is the p99 of one metric in one phase so far, for the progress line.
func (rc *recorder) quick(metric, phase string) time.Duration {
	rc.mu.Lock()
	xs := append([]time.Duration(nil), rc.m[metric][phase]...)
	rc.mu.Unlock()
	return summarize(xs).P99
}

// summaries returns metric → phase → summary, plus an "all" phase per metric.
func (rc *recorder) summaries() map[string]map[string]Summary {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	out := map[string]map[string]Summary{}
	for metric, byPhase := range rc.m {
		out[metric] = map[string]Summary{}
		var all []time.Duration
		for p, xs := range byPhase {
			out[metric][p] = summarize(xs)
			all = append(all, xs...)
		}
		out[metric]["all"] = summarize(all)
	}
	return out
}

// Summary is a latency distribution.
type Summary struct {
	N   int           `json:"n"`
	P50 time.Duration `json:"p50_ns"`
	P95 time.Duration `json:"p95_ns"`
	P99 time.Duration `json:"p99_ns"`
	Max time.Duration `json:"max_ns"`
}

func summarize(xs []time.Duration) Summary {
	if len(xs) == 0 {
		return Summary{}
	}
	s := append([]time.Duration(nil), xs...)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	at := func(p float64) time.Duration {
		i := int(p*float64(len(s))+0.999999) - 1
		return s[max(0, min(i, len(s)-1))]
	}
	return Summary{N: len(s), P50: at(0.50), P95: at(0.95), P99: at(0.99), Max: s[len(s)-1]}
}

// merge folds several phases' samples into one summary (e.g. steady + cooldown).
func (rc *recorder) merged(metric string, phases ...string) Summary {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	var xs []time.Duration
	for _, p := range phases {
		xs = append(xs, rc.m[metric][p]...)
	}
	return summarize(xs)
}

func ms(d time.Duration) string {
	if d == 0 {
		return "-"
	}
	return fmt.Sprintf("%.0fms", float64(d)/float64(time.Millisecond))
}
