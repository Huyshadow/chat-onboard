package sim

import (
	"context"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/cs/adapters/corehttp"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/cs/adapters/tcp"
	"github.com/huydang/backend/internal/testenv"
)

// The same seed must build the same graph: a failing run is only worth something if it can be
// repeated. Every user must be in at least one conversation (a user with none would never send,
// and the run would quietly measure fewer people), and no conversation may list a member twice
// (fan-out would owe that member two deliveries).
func TestGraphIsDeterministicAndEveryoneTalks(t *testing.T) {
	a, b := buildGraph(1000, 7, 100, "x"), buildGraph(1000, 7, 100, "x")
	if len(a.convs) != len(b.convs) {
		t.Fatalf("same seed, %d vs %d convs", len(a.convs), len(b.convs))
	}
	for k := range a.convs {
		if a.convs[k].ID != b.convs[k].ID || len(a.convs[k].Members) != len(b.convs[k].Members) {
			t.Fatalf("conv %d differs between two builds of the same seed", k)
		}
		seen := map[int]bool{}
		for _, m := range a.convs[k].Members {
			if seen[m] {
				t.Fatalf("conv %d lists user %d twice", a.convs[k].ID, m)
			}
			seen[m] = true
		}
	}
	for u, cs := range a.byUser {
		if len(cs) == 0 {
			t.Fatalf("user %d is in no conversation", u)
		}
	}
	s := a.stats()
	if s.BigGroup != 50 || s.OneToOne != 3000 || s.Groups != 100+10+1 {
		t.Fatalf("graph shape: %+v", s)
	}
	if a.convOf(100+int64(len(a.convs))) != nil || a.convOf(99) != nil || a.convOf(100) == nil {
		t.Fatal("convOf must answer only for the run's own conversation ids")
	}
}

// A body that isn't the sim's marker (a demo user's "hello", DeskFlow's own text, a garbled
// number) must not become a latency sample: one bogus due time would wreck a p99.
func TestParseBodyOnlyTrustsTheMarker(t *testing.T) {
	due := time.Unix(0, 1_700_000_000_123_456_789)
	if got, what, ok := parseBody("sim 1700000000123456789 text 3-4 ···"); !ok || !got.Equal(due) || what != "text" {
		t.Fatalf("marker not parsed: %v %q %v", got, what, ok)
	}
	for _, b := range []string{"hello", "sim abc text", "sim 12", "sim -5 text", "load 1 2 x", ""} {
		if _, _, ok := parseBody(b); ok {
			t.Fatalf("%q parsed as a sim marker", b)
		}
	}
}

// Percentiles are exact and never read past the end: p99 of 100 samples is the 99th, and an
// empty set is a zero summary rather than a panic.
func TestSummarizeIsExact(t *testing.T) {
	var xs []time.Duration
	for i := 100; i >= 1; i-- {
		xs = append(xs, time.Duration(i)*time.Millisecond)
	}
	s := summarize(xs)
	if s.N != 100 || s.P50 != 50*time.Millisecond || s.P99 != 99*time.Millisecond || s.Max != 100*time.Millisecond {
		t.Fatalf("summary: %+v", s)
	}
	if summarize(nil) != (Summary{}) {
		t.Fatal("empty input must summarize to zero")
	}
	rc := newRecorder()
	rc.add("ack", "steady", 10*time.Millisecond)
	rc.add("ack", "cooldown", 30*time.Millisecond)
	rc.add("ack", "peak", 90*time.Millisecond)
	if m := rc.merged("ack", "steady", "cooldown"); m.N != 2 || m.Max != 30*time.Millisecond {
		t.Fatalf("merged must only fold the named phases: %+v", m)
	}
	if rc.count("ack") != 3 || rc.quick("ack", "peak") != 90*time.Millisecond {
		t.Fatal("count/quick")
	}
	if all := rc.summaries()["ack"]["all"]; all.N != 3 {
		t.Fatalf("the all phase must hold every sample: %+v", all)
	}
}

// The log audit is the run's evidence that nothing went wrong quietly: a panic or a race must
// be found wherever it is, and WARN/ERROR lines grouped by node and message so a reader sees
// "ERROR core-1: fanout failed ×12" instead of 12 lines.
func TestAuditLineClassifies(t *testing.T) {
	a := LogAudit{ByLevel: map[string]int64{}, Messages: map[string]int64{}}
	for _, l := range []string{
		`time=x level=INFO msg="cs listening" node=cs-1`,
		`time=x level=ERROR msg="fanout failed" node=core-1 err=boom`,
		`time=x level=ERROR msg="fanout failed" node=core-1 err=boom2`,
		`time=x level=WARN msg=slow node=cs-2`,
		`panic: runtime error: index out of range`,
		`WARNING: DATA RACE`,
	} {
		auditLine(&a, l)
	}
	if a.Lines != 6 || a.Panics != 1 || a.Races != 1 || a.ByLevel["ERROR"] != 2 || a.ByLevel["INFO"] != 1 {
		t.Fatalf("audit: %+v", a)
	}
	if a.Messages["ERROR core-1: fanout failed"] != 2 || a.Messages["WARN cs-2: slow"] != 1 {
		t.Fatalf("messages: %v", a.Messages)
	}
	if len(a.Samples) != 3 {
		t.Fatalf("one sample per distinct ERROR plus the panic and the race, got %v", a.Samples)
	}
}

// Only counters that moved during the run are reported, and memstats (always moving) never are.
func TestDiffVarsKeepsWhatMoved(t *testing.T) {
	before := map[string]map[string]float64{"n": {"rate_limited": 2, "breaker_open": 5, "memstats.x": 1}}
	after := map[string]map[string]float64{"n": {"rate_limited": 2, "breaker_open": 9, "memstats.x": 7, "sends.ok": 3}}
	d := diffVars(before, after)["n"]
	if len(d) != 2 || d["breaker_open"] != 4 || d["sends.ok"] != 3 {
		t.Fatalf("delta: %v", d)
	}
}

// A run that kept every promise passes; one slow p99 or a single message missing on one device
// fails it. A run with no samples for a latency SLO fails too: "nothing measured" is not "fast".
func TestJudge(t *testing.T) {
	cfg := Config{}.withDefaults()
	good := func() *Report {
		lat := map[string]map[string]Summary{}
		for _, m := range []string{"connect", "ack", "deliver", "catchup", "catchup_storm", "receipt", "recall", "upload"} {
			lat[m] = map[string]Summary{"login": {N: 1, P99: time.Millisecond}, "steady": {N: 1, P99: time.Millisecond},
				"peak": {N: 1, P99: time.Millisecond}, "cooldown": {N: 1, P99: time.Millisecond}}
		}
		return &Report{Latency: lat, Counts: map[string]int64{"sent": 100}, Check: Check{LogRows: 100},
			Logs: LogAudit{ByLevel: map[string]int64{}}}
	}
	for _, r := range judge(cfg, good()) {
		if !r.Pass {
			t.Fatalf("a clean run failed %q: %s", r.Name, r.Actual)
		}
	}
	slow := good()
	slow.Latency["deliver"]["peak"] = Summary{N: 1, P99: 3 * time.Second}
	missing := good()
	missing.Check.MissingAtDrain = 1
	empty := good()
	delete(empty.Latency, "receipt")
	for name, rep := range map[string]*Report{"slow": slow, "missing": missing, "empty": empty} {
		failed := 0
		for _, r := range judge(cfg, rep) {
			if !r.Pass {
				failed++
			}
		}
		if failed != 1 {
			t.Fatalf("%s: want exactly one failed SLO, got %d", name, failed)
		}
	}
}

// The client half: a DELIVER above a gap must not move the cursor past the hole, a duplicate
// must be dropped (and counted), and the missing seq arriving closes the gap in one step.
func TestUserCursorAndDedupe(t *testing.T) {
	r := &runner{cfg: Config{}.withDefaults(), g: buildGraph(10, 1, 500, "t"), rec: newRecorder(),
		counts: map[string]int64{}, reads: map[readKey]time.Time{}, recalls: map[[2]int64]time.Time{}}
	r.phases = []phase{{Name: "steady", From: time.Now().Add(-time.Hour), To: time.Now().Add(time.Hour)}}
	u := newUser(r, 0)
	conv := u.convs[0]
	now := time.Now()
	u.apply(proto.Message{ConvID: conv, ServerID: 1, Sender: "x"}, true, now)
	u.apply(proto.Message{ConvID: conv, ServerID: 3, Sender: "x"}, true, now)
	if u.cursor[conv] != 1 || u.maxSeen[conv] != 3 {
		t.Fatalf("cursor %d maxSeen %d: a seq above a hole moved the cursor", u.cursor[conv], u.maxSeen[conv])
	}
	u.apply(proto.Message{ConvID: conv, ServerID: 3, Sender: "x"}, true, now)
	if r.counts["duplicates"] != 1 {
		t.Fatal("a re-delivered seq must count as a duplicate and be dropped")
	}
	u.apply(proto.Message{ConvID: conv, ServerID: 2, Sender: "x"}, true, now)
	if u.cursor[conv] != 3 {
		t.Fatalf("cursor %d: filling the hole must advance over everything above it", u.cursor[conv])
	}
	u.apply(proto.Message{ConvID: 999_999, ServerID: 1}, true, now)
	if _, ok := u.got[999_999]; ok {
		t.Fatal("a conversation the user isn't in must be ignored, not adopted")
	}
}

// Receipts: a RECEIPT counts as "seen" only when it newly covers one of the user's own
// messages. The first version also timed RECEIPTs that a later DELIVERED triggered against the
// old READ and reported a 30s p99 on a healthy cluster.
func TestReceiptCountsOnlyNewlySeenOwnMessages(t *testing.T) {
	r := &runner{cfg: Config{}.withDefaults(), g: buildGraph(10, 1, 500, "t"), rec: newRecorder(),
		counts: map[string]int64{}, reads: map[readKey]time.Time{}, recalls: map[[2]int64]time.Time{}}
	r.phases = []phase{{Name: "steady", From: time.Now().Add(-time.Hour), To: time.Now().Add(time.Hour)}}
	u := newUser(r, 0)
	conv := u.convs[0]
	u.own[conv] = []int64{5}
	r.noteRead(conv, "bob", 4, time.Now().Add(-time.Minute))
	r.noteRead(conv, "bob", 6, time.Now().Add(-10*time.Millisecond))
	u.onReceipt(proto.ReceiptMsg{ConvID: conv, User: "bob", ReadSeq: 4}, time.Now())
	if r.rec.count("receipt") != 0 {
		t.Fatal("a READ below the user's own message is not a 'seen' for it")
	}
	u.onReceipt(proto.ReceiptMsg{ConvID: conv, User: "bob", ReadSeq: 6}, time.Now())
	u.onReceipt(proto.ReceiptMsg{ConvID: conv, User: "bob", ReadSeq: 6, DeliveredSeq: 7}, time.Now())
	if r.rec.count("receipt") != 1 || r.rec.quick("receipt", "steady") > time.Second {
		t.Fatalf("want one fast sample, got %d (p99 %s)", r.rec.count("receipt"), r.rec.quick("receipt", "steady"))
	}
}

// startStack runs one core and one CS on loopback (as internal/tools/load's tests do).
func startStack(t *testing.T) (string, string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	rdb := testenv.Redis(t)
	seq := appchat.NewSequencer(postgres.NewMessages(st))
	leases := corewire.RedisLeases(rdb, "core-sim", "http://unused", seq.Forget)
	leases.Tick(ctx)
	rt := corewire.New(corewire.Config{Node: "core-sim", Addr: "http://unused", Store: st, Seq: seq,
		Leases: leases, Redis: rdb})
	mux := http.NewServeMux()
	mux.Handle("/", rt.Handler())
	dh := corewire.NewDifference(corewire.DifferenceConfig{Store: st, Redis: rdb})
	mux.Handle("/difference", dh) // the core's public mux: v5 catch-up is HTTP
	mux.Handle("/history", dh)
	core := httptest.NewServer(mux)
	t.Cleanup(core.Close)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go tcp.New(tcp.Config{Node: "cs-sim", Core: corehttp.New(corehttp.Config{Cores: []string{core.URL}}),
		Presence: csredis.NewPresence(rdb), Subscriber: csredis.NewSubscriber(rdb, "cs-sim")}).Serve(ctx, ln)
	return ln.Addr().String(), core.URL
}

// A whole (short) day against a real core and CS: login, traffic, recalls, churn and the
// reconnect storm, then the after-run check. Whatever the machine's speed, the correctness
// promises must hold: every ACK is in the Log, every device ends with every message, nothing is
// refused, and the storm's users caught up.
func TestRunADayAgainstRealStack(t *testing.T) {
	addr, core := startStack(t)
	rep, err := Run(context.Background(), Config{CS: []string{addr}, Cores: []string{core}, Admin: []string{core},
		PG: testenv.PGURL(t), Users: 30, Ramp: time.Second, Steady: 3 * time.Second, SteadyRate: 1,
		Peak: 2 * time.Second, PeakRate: 2, Cooldown: time.Second, StormShare: 0.5, ChurnPerMin: 3,
		OfflineMin: 500 * time.Millisecond, OfflineMax: time.Second, FileProb: -1, RecallProb: 0.05,
		Drain: 15 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	c := rep.Check
	if !c.OK || c.Acked == 0 || c.LogRows < c.Acked || c.Owed == 0 {
		t.Fatalf("check: %+v", c)
	}
	if rep.Counts["send_failed"] != 0 || len(rep.ErrorCodes) != 0 {
		t.Fatalf("refusals on a healthy stack: %v %v %v", rep.Counts, rep.ErrorCodes, rep.Errors)
	}
	if rep.Latency["deliver"]["all"].N == 0 || rep.Latency["catchup_storm"]["all"].N == 0 || rep.Counts["storm_dropped"] == 0 {
		t.Fatalf("the day must have deliveries and a storm that caught up: %v", rep.Counts)
	}
	var names []string
	for _, s := range rep.SLOs {
		names = append(names, s.Name)
	}
	if !strings.Contains(strings.Join(names, "|"), "every online device has every message after the drain") {
		t.Fatalf("SLO table is missing the completeness promise: %v", names)
	}
}

// A chaos plan is typed on a command line: a typo must be refused before the run starts, not
// discovered 3 minutes in when the failover it meant to cause never happens.
func TestParseChaos(t *testing.T) {
	ev, err := ParseChaos("10s:kill cs-2, 25s:start cs-2,")
	if err != nil || len(ev) != 2 || ev[0].At != 10*time.Second || strings.Join(ev[1].Args, " ") != "start cs-2" {
		t.Fatalf("parsed %+v, %v", ev, err)
	}
	for _, bad := range []string{"kill cs-2", "10:kill cs-2", "10s:", "x:y"} {
		if _, err := ParseChaos(bad); err == nil {
			t.Fatalf("%q accepted", bad)
		}
	}
	if ev, err := ParseChaos(""); err != nil || len(ev) != 0 {
		t.Fatal("no chaos is a valid plan")
	}
}

// Under chaos the latency promises move to the recovery budget and say so in their name, while
// completeness stays strict: a failover may be slow, it may never lose a message.
func TestJudgeUnderChaos(t *testing.T) {
	cfg := Config{Chaos: []ChaosEvent{{At: time.Second, Args: []string{"kill", "cs-2"}}}}.withDefaults()
	rep := &Report{Latency: map[string]map[string]Summary{"deliver": {"peak": {N: 5, P99: 4 * time.Second}}},
		Counts: map[string]int64{"sent": 10}, Check: Check{LogRows: 10, MissingAtDrain: 1}, Logs: LogAudit{ByLevel: map[string]int64{"ERROR": 3}}}
	res := map[string]SLOResult{}
	for _, r := range judge(cfg, rep) {
		res[r.Name] = r
	}
	if r := res["message on an online screen, peak (chaos budget)"]; !r.Pass {
		t.Fatalf("4s is inside the 10s chaos budget: %+v", r)
	}
	if r := res["every online device has every message after the drain"]; r.Pass {
		t.Fatal("a missing message must fail a chaos run too")
	}
	if r := res["node logs: ERROR lines (info under chaos)"]; !r.Pass {
		t.Fatal("ERROR lines are expected when nodes are killed")
	}
	if r := res["every chaos event took effect"]; !r.Pass {
		t.Fatalf("no event failed, the chaos SLO must pass: %+v", r)
	}
	rep.Counts["chaos_failed"] = 1
	for _, r := range judge(cfg, rep) {
		if r.Name == "every chaos event took effect" && r.Pass {
			t.Fatal("a chaos event that failed to run must fail the run: it proved nothing")
		}
	}
}
