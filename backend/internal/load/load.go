// Package load is the clone's non-functional test: a stress test that drives real CS sockets at
// a fixed rate, step by step, until the cluster breaks its latency SLO, and then checks that
// nothing it ACKed was lost on the way.
//
// Three choices make the numbers worth trusting:
//   - Open loop. Sends are scheduled at the target rate whether or not the server keeps up, and
//     latency is measured from when a send was DUE, not from when it went out. A closed-loop
//     tester (send, wait for the ACK, send the next) slows down with the server and hides the
//     very stalls you are looking for; that blind spot is called "coordinated omission".
//   - Real clients. Every simulated user is a v2 socket on a CS, with HELLO, PINGs, resends on
//     "retry"/"rate_limited" and reconnects, so the load takes the same path as zcli's.
//   - Correctness under load. Every ACKed message must reach every other member of its
//     conversation (live DELIVER, or a SYNC afterwards) and be in Postgres. Speed that loses
//     messages is not a pass.
package load

import (
	"context"
	"fmt"
	"io"
	"math"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
)

// Config is one load run. Zero values get the defaults in withDefaults.
type Config struct {
	CS       []string // CS addresses; users are spread over them round-robin
	PG       string   // Postgres URL: seeds the load conversations and checks the Log at the end
	Users    int      // simulated users, one device each; 0 sizes it from the top step
	ConvSize int      // members per conversation: 2 is a 1-1 chat, more is a group (fan-out ×(n-1))

	Steps    []float64     // target send rates (messages/s), run in order
	StepDur  time.Duration // how long each step sends
	BodySize int           // bytes per message body

	SLOP99       time.Duration // a step fails if its ACK p99 is above this
	DeliverP99   time.Duration // ... or its DELIVER p99 is above this
	MaxErrorRate float64       // ... or more than this fraction of its sends got an ERROR
	KeepGoing    bool          // run every step even after one fails

	Drain     time.Duration // after the last step, how long to wait for ACKs and DELIVERs to settle
	Resources bool          // sample docker stats and the chat processes mid-step
	Log       io.Writer     // progress lines; nil discards them

	// AuthSecret (ZL-M7 A9): when the cluster runs with CHAT_AUTH_SECRET, the load tool plays the
	// login service and mints each simulated device its own token. nil = no tokens.
	AuthSecret []byte
}

// Per-device budget the load stays under when it sizes Users itself: half the CS's default
// limit (session.DefaultSendRate = 20/s), so the rate limiter never shapes the result. Load that
// trips the limiter measures the limiter, not the cluster.
const perDeviceRate = 10

func (c Config) withDefaults() Config {
	if len(c.CS) == 0 {
		c.CS = []string{"127.0.0.1:7001", "127.0.0.1:7002"}
	}
	if c.ConvSize < 2 {
		c.ConvSize = 2
	}
	if len(c.Steps) == 0 {
		c.Steps = []float64{50, 100, 200, 400, 800, 1600}
	}
	if c.StepDur <= 0 {
		c.StepDur = 20 * time.Second
	}
	if c.BodySize <= 0 {
		c.BodySize = 64
	}
	if c.SLOP99 <= 0 {
		c.SLOP99 = 500 * time.Millisecond
	}
	if c.DeliverP99 <= 0 {
		c.DeliverP99 = time.Second
	}
	if c.MaxErrorRate <= 0 {
		c.MaxErrorRate = 0.01
	}
	if c.Drain <= 0 {
		c.Drain = 30 * time.Second
	}
	if c.Users <= 0 {
		top := 0.0
		for _, s := range c.Steps {
			top = max(top, s)
		}
		c.Users = max(20, int(math.Ceil(top/perDeviceRate)))
	}
	c.Users = max(c.ConvSize, c.Users/c.ConvSize*c.ConvSize)
	if c.Log == nil {
		c.Log = io.Discard
	}
	return c
}

// Report is everything a run measured. It is also written as JSON, so two runs can be compared.
type Report struct {
	Started    time.Time     `json:"started"`
	CS         []string      `json:"cs"`
	Users      int           `json:"users"`
	ConvSize   int           `json:"conv_size"`
	ConvBase   int64         `json:"conv_base"` // load conversations are ConvBase .. ConvBase+Users/ConvSize-1
	Steps      []StepReport  `json:"steps"`
	ClockDrift time.Duration `json:"clock_drift_ns,omitempty"`
	Knee       float64       `json:"knee_per_s"` // the highest target rate that passed; 0 if none did
	Check      Check         `json:"check"`
}

// StepReport is one rate step. Latencies count every send that was DUE in this step, even when
// its ACK came later; a send still unACKed when the numbers are taken counts with the time it
// has waited so far, so a backlog can't make p99 look better than it is.
type StepReport struct {
	Target     float64          `json:"target_per_s"`
	Sent       int64            `json:"sent"`
	Acked      int64            `json:"acked"`
	Rate       float64          `json:"acked_per_s"` // ACKs that arrived during the step, per second
	Ack        Summary          `json:"ack"`
	Deliver    Summary          `json:"deliver"`
	Errors     map[string]int64 `json:"errors,omitempty"`
	Dropped    int64            `json:"dropped,omitempty"` // a device's send queue was full: the load generator itself fell behind
	Backlog    int64            `json:"backlog"`           // sends due in this step still unACKed when it was judged
	Machine    []string         `json:"machine,omitempty"`
	Pass       bool             `json:"pass"`
	Why        string           `json:"why,omitempty"`
	Duration   time.Duration    `json:"duration_ns"`
	ClockDrift time.Duration    `json:"clock_drift_ns,omitempty"`
}

// Check is the correctness half of the report: what happened to every message the run ACKed.
type Check struct {
	Acked       int64 `json:"acked"`       // distinct messages the cluster ACKed
	Owed        int64 `json:"owed"`        // deliveries those owe: one per other member
	Live        int64 `json:"live"`        // arrived as a live DELIVER
	ViaSync     int64 `json:"via_sync"`    // missed live, returned by SYNC afterwards (the client's normal repair)
	Lost        int64 `json:"lost"`        // not even SYNC returns it: a real bug
	Duplicates  int64 `json:"duplicates"`  // one device got the same seq twice (clients dedupe; informational)
	Unacked     int64 `json:"unacked"`     // sends that never got an ACK, even after the drain
	Failed      int64 `json:"failed"`      // sends refused for good (forbidden, bad_request)
	LogRows     int64 `json:"log_rows"`    // rows the Postgres Log holds for the load conversations
	OutboxLeft  int64 `json:"outbox_left"` // outbox rows still waiting after the drain
	Disconnects int64 `json:"disconnects"` // sockets that dropped and reconnected
	OK          bool  `json:"ok"`
}

// runner is one run's shared state. Devices report into it from their reader goroutines.
type runner struct {
	cfg     Config
	base    int64 // first load conv id
	devices []*device
	steps   []*stepStats

	mu   sync.Mutex
	seqs map[int64]map[int64]int // conv → seq → index of the device that sent it, for every ACK

	delivered   atomic.Int64 // distinct (device, seq) DELIVERs
	duplicates  atomic.Int64
	failed      atomic.Int64
	disconnects atomic.Int64
}

// Run seeds the load conversations, connects every device, runs the steps, drains, and checks.
func Run(ctx context.Context, cfg Config) (*Report, error) {
	cfg = cfg.withDefaults()
	r := &runner{cfg: cfg, seqs: map[int64]map[int64]int{},
		base: 1_000_000_000 + time.Now().Unix()%1_000_000*10_000}
	rep := &Report{Started: time.Now(), CS: cfg.CS, Users: cfg.Users, ConvSize: cfg.ConvSize, ConvBase: r.base}

	if err := r.seed(ctx); err != nil {
		return nil, fmt.Errorf("seed: %w", err)
	}
	fmt.Fprintf(cfg.Log, "load: %d users in %d conversations of %d (conv %d..), on %v\n",
		cfg.Users, cfg.Users/cfg.ConvSize, cfg.ConvSize, r.base, cfg.CS)

	runCtx, stop := context.WithCancel(ctx)
	defer stop()
	if err := r.connect(runCtx); err != nil {
		return nil, err
	}

	next := 0
	for i, rate := range cfg.Steps {
		if ctx.Err() != nil {
			break
		}
		st := &stepStats{target: rate, errors: map[string]int64{}}
		r.steps = append(r.steps, st)
		next = r.runStep(ctx, i, st, next)
		sr := r.judge(i, st)
		fmt.Fprintln(cfg.Log, progressLine(i, len(cfg.Steps), sr))
		if !sr.Pass && !cfg.KeepGoing {
			break
		}
	}

	r.drain(ctx)
	// Final numbers include ACKs and DELIVERs that arrived after their step was judged.
	for i, st := range r.steps {
		sr := r.judge(i, st)
		rep.Steps = append(rep.Steps, sr)
		if sr.Pass && sr.Target > rep.Knee {
			rep.Knee = sr.Target
		}
	}
	rep.Check = r.check(ctx)
	end := time.Now()
	rep.ClockDrift = time.Duration(end.UnixNano()-rep.Started.UnixNano()) - end.Sub(rep.Started)
	if !rep.ValidTiming() {
		rep.Knee = 0
		for i := range rep.Steps {
			rep.Steps[i].Pass = false
			rep.Steps[i].Why = "invalid timing: wall/monotonic clock discontinuity"
		}
	}
	stop()
	return rep, nil
}

// seed makes the load users members of fresh conversations: ids from a per-run base, so every
// run starts at seq 1 and the final Log count covers exactly this run. The membership cache in
// every core hears about the INSERT through the conv_members NOTIFY trigger.
func (r *runner) seed(ctx context.Context) error {
	conn, err := pgx.Connect(ctx, r.cfg.PG)
	if err != nil {
		return err
	}
	defer conn.Close(ctx)
	convs := make([]int64, r.cfg.Users)
	users := make([]string, r.cfg.Users)
	for i := range r.cfg.Users {
		convs[i] = r.convOf(i)
		users[i] = r.userOf(i)
	}
	_, err = conn.Exec(ctx, `INSERT INTO conv_members SELECT * FROM unnest($1::bigint[], $2::text[]) ON CONFLICT DO NOTHING`, convs, users)
	return err
}

func (r *runner) convOf(user int) int64 { return r.base + int64(user/r.cfg.ConvSize) }
func (r *runner) userOf(user int) string {
	return fmt.Sprintf("load-%d-u%d", r.base%1_000_000_000/10_000, user)
}

// connect opens every device's socket, 50 HELLOs at a time, and fails the run if any of them
// can't connect at all: a load run with half its users missing measures nothing useful.
func (r *runner) connect(ctx context.Context) error {
	r.devices = make([]*device, r.cfg.Users)
	ready := make(chan error, r.cfg.Users)
	gate := make(chan struct{}, 50)
	for i := range r.cfg.Users {
		d := newDevice(r, i)
		r.devices[i] = d
		go func() {
			gate <- struct{}{}
			d.run(ctx, func(err error) { <-gate; ready <- err })
		}()
	}
	for range r.cfg.Users {
		if err := <-ready; err != nil {
			return fmt.Errorf("connect: %w", err)
		}
	}
	return nil
}

// runStep sends at st.target for StepDur, round-robin over devices starting at next, and
// returns where the round-robin stopped. Each send's due time is start + n/rate exactly, so a
// late scheduler tick can't move a send's clock.
func (r *runner) runStep(ctx context.Context, i int, st *stepStats, next int) int {
	total := int(st.target * r.cfg.StepDur.Seconds())
	start := time.Now()
	if r.cfg.Resources {
		go func() {
			select {
			case <-time.After(r.cfg.StepDur / 2):
				m := sampleMachine(ctx)
				st.mu.Lock()
				st.machine = m
				st.mu.Unlock()
			case <-ctx.Done():
			}
		}()
	}
	tick := time.NewTicker(5 * time.Millisecond)
	defer tick.Stop()
	for n := 0; n < total; {
		due := min(total, int(st.target*time.Since(start).Seconds()))
		for ; n < due; n++ {
			d := r.devices[next%len(r.devices)]
			next++
			d.enqueue(i, start.Add(time.Duration(float64(n)/st.target*float64(time.Second))))
		}
		select {
		case <-ctx.Done():
			return next
		case <-tick.C:
		}
	}
	st.mu.Lock()
	end := time.Now()
	st.window = end.Sub(start)
	st.clockDrift = time.Duration(end.UnixNano()-start.UnixNano()) - st.window
	st.ackedInWindow = st.acked
	st.mu.Unlock()
	// Give the step's last sends a moment to be ACKed before judging it, so a healthy step
	// doesn't show the final half-second of sends as a backlog.
	settle := time.Now().Add(2 * time.Second)
	for time.Now().Before(settle) && r.backlog(i) > 0 && ctx.Err() == nil {
		time.Sleep(50 * time.Millisecond)
	}
	return next
}

// backlog counts sends due in step i that are still waiting for an ACK.
func (r *runner) backlog(i int) int64 {
	var n int64
	for _, d := range r.devices {
		d.mu.Lock()
		for _, m := range d.pending {
			if m.step == i {
				n++
			}
		}
		d.mu.Unlock()
	}
	return n
}

// waiting returns how long each still-unACKed send of step i has waited so far.
func (r *runner) waiting(i int, now time.Time) []time.Duration {
	var w []time.Duration
	for _, d := range r.devices {
		d.mu.Lock()
		for _, m := range d.pending {
			if m.step == i {
				w = append(w, now.Sub(m.due))
			}
		}
		d.mu.Unlock()
	}
	return w
}

// judge turns a step's raw numbers into its report and verdict.
func (r *runner) judge(i int, st *stepStats) StepReport {
	now := time.Now()
	waiting := r.waiting(i, now)
	st.mu.Lock()
	defer st.mu.Unlock()
	sr := StepReport{Target: st.target, Sent: st.sent, Acked: st.acked, Dropped: st.dropped,
		Backlog: int64(len(waiting)), Machine: st.machine, Duration: st.window, ClockDrift: st.clockDrift,
		Ack: summarize(append(append([]time.Duration(nil), st.ack...), waiting...)), Deliver: summarize(st.deliver)}
	if st.window > 0 {
		sr.Rate = float64(st.ackedInWindow) / st.window.Seconds()
	}
	var errs int64
	if len(st.errors) > 0 {
		sr.Errors = map[string]int64{}
		for k, v := range st.errors {
			sr.Errors[k] = v
			errs += v
		}
	}
	sr.Pass, sr.Why = verdict(r.cfg, sr, errs)
	return sr
}

// verdict applies the SLO. Each reason is one a user of a chat app would feel: messages slow
// to send, slow to arrive, failing, or piling up.
func verdict(cfg Config, sr StepReport, errs int64) (bool, string) {
	switch {
	case clockDiscontinuity(sr.ClockDrift):
		return false, fmt.Sprintf("invalid timing: wall/monotonic drift %s", sr.ClockDrift)
	case sr.Sent == 0:
		return false, "nothing sent"
	case sr.Ack.P99 > cfg.SLOP99:
		return false, fmt.Sprintf("ack p99 %s > %s", ms(sr.Ack.P99), ms(cfg.SLOP99))
	case sr.Deliver.P99 > cfg.DeliverP99:
		return false, fmt.Sprintf("deliver p99 %s > %s", ms(sr.Deliver.P99), ms(cfg.DeliverP99))
	case float64(errs+sr.Dropped) > cfg.MaxErrorRate*float64(sr.Sent):
		return false, fmt.Sprintf("errors %d of %d sends", errs+sr.Dropped, sr.Sent)
	case float64(sr.Backlog) > 0.01*float64(sr.Sent):
		return false, fmt.Sprintf("backlog %d unACKed", sr.Backlog)
	}
	return true, ""
}

// drain waits until every send is ACKed and every owed DELIVER arrived, or until nothing has
// moved for 3s, or until Drain runs out.
func (r *runner) drain(ctx context.Context) {
	deadline := time.Now().Add(r.cfg.Drain)
	lastMove, last := time.Now(), int64(-1)
	for time.Now().Before(deadline) && ctx.Err() == nil {
		pending := int64(0)
		for i := range r.steps {
			pending += r.backlog(i)
		}
		got := r.delivered.Load()
		if pending == 0 && got >= r.owed() {
			return
		}
		if got != last {
			last, lastMove = got, time.Now()
		} else if pending == 0 && time.Since(lastMove) > 3*time.Second {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// owed is how many DELIVERs the ACKed messages owe: one per member other than the sender.
func (r *runner) owed() int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	var n int64
	for _, s := range r.seqs {
		n += int64(len(s))
	}
	return n * int64(r.cfg.ConvSize-1)
}

// recordAck notes an ACKed message for the final check and its latency for its step.
func (r *runner) recordAck(m *outMsg, from int, seq int64, lat time.Duration) {
	r.mu.Lock()
	conv := r.convOf(from)
	if r.seqs[conv] == nil {
		r.seqs[conv] = map[int64]int{}
	}
	r.seqs[conv][seq] = from
	r.mu.Unlock()
	st := r.steps[m.step]
	st.mu.Lock()
	st.acked++
	st.ack = append(st.ack, lat)
	st.mu.Unlock()
}

// stepStats is one step's raw numbers, written by every device's reader goroutine.
type stepStats struct {
	target float64

	mu            sync.Mutex
	sent, acked   int64
	ackedInWindow int64
	dropped       int64
	window        time.Duration
	clockDrift    time.Duration
	ack, deliver  []time.Duration
	errors        map[string]int64
	machine       []string
}

// SampleMachine is sampleMachine for other measurement tools (`chat sim`): one snapshot of the
// containers' and the chat processes' CPU and memory.
func SampleMachine(ctx context.Context) []string { return sampleMachine(ctx) }

// ValidTiming rejects windows where wall timestamps and monotonic elapsed time diverged.
// Host sleep on macOS can pause monotonic time while encoded delivery timestamps keep aging.
func (r *Report) ValidTiming() bool {
	if clockDiscontinuity(r.ClockDrift) {
		return false
	}
	for _, step := range r.Steps {
		if clockDiscontinuity(step.ClockDrift) {
			return false
		}
	}
	return true
}

// clockDiscontinuity allows normal clock adjustments but rejects a one-second discrepancy.
func clockDiscontinuity(drift time.Duration) bool { return drift > time.Second || drift < -time.Second }
