// Package sim is the clone's "a day in the life" test: a thousand simulated people using the app
// the way people do, against a running cluster, judged by the SLOs a real-time chat app is held to.
//
// `chat load` (internal/tools/load) asks "how fast can it go?": one conversation per user, one message
// rate, steps until it breaks. `chat sim` asks "is it a good app at this size?":
//
//   - A social graph, not a load pattern. Every user is in several 1-1 chats and a few groups,
//     including one big group, so a message fans out to 1, 5, 40 or 50 devices.
//   - People, not a rate. Each user sends on their own Poisson clock, reads what arrives
//     (READ → the sender's RECEIPT), sometimes recalls a message or sends a file, goes offline and
//     comes back (catch-up through the too_far snapshot and GET /history), and a share of them reconnect at once, the way
//     a whole office does when the Wi-Fi comes back.
//   - A client that behaves like one: cursors per conversation, gap detection that reads history, dedupe,
//     resends after "retry" with zcli's backoff.
//   - DeskFlow in the room: some users are real DeskFlow chat runtimes (protocol v1, their own
//     encrypted database), launched by the sim (`--deskflow`), checked against the same Log.
//   - SLOs on what a person feels (connect, ACK, arrival, catch-up, receipts, recalls, files),
//     correctness after the run (nothing lost, no hole in anyone's history), and the cluster's own
//     evidence: the new lines in every node's log and the counters on /debug/vars.
package sim

import (
	"fmt"
	"io"
	"strings"
	"time"
)

// Config is one simulation. Zero values get the defaults in withDefaults.
type Config struct {
	CS    []string // CS addresses; users are spread over them
	Cores []string // core base URLs: media uploads and downloads, /debug/vars
	Admin []string // CS admin base URLs (/debug/vars)
	PG    string   // Postgres URL: seeds the graph, checks the Log at the end

	Users int   // simulated people, one device each (DeskFlow ones included)
	Seed  int64 // graph and behaviour seed: the same seed builds the same graph

	Ramp       time.Duration // the login storm: every user connects within this window
	Steady     time.Duration // normal traffic
	SteadyRate float64       // messages per second per online user while steady
	Peak       time.Duration // the evening peak
	PeakRate   float64       // messages per second per online user at peak
	Cooldown   time.Duration // steady traffic again, while churned users come back

	ChurnPerMin float64       // share of online users that go offline each minute
	OfflineMin  time.Duration // an offline spell lasts between OfflineMin..
	OfflineMax  time.Duration // ..and OfflineMax
	StormShare  float64       // share of users whose socket drops at once in the middle of the peak

	ReadProb   float64 // chance a user reads a conversation after a message arrives in it
	RecallProb float64 // chance an action is a recall of one of the user's recent messages
	FileProb   float64 // chance an action is a file
	FileSize   int     // bytes per file

	Drain time.Duration // after the last send: how long to wait for ACKs, deliveries, catch-ups

	DeskFlow    int    // users handed to DeskFlow chat runtimes; 0 = none
	DeskFlowDir string // the DeskFlow checkout that runs them
	ChatDir     string // this checkout (DeskFlow's lab reads the Log through its docker compose)
	PGDatabase  string // the database name in PG, for DeskFlow's psql

	Logs     []string // node log files to audit (only lines written during the run count)
	Manifest string   // where to write the manifest DeskFlow reads

	SLO SLO

	// Chaos is a list of failures to cause during the peak (offsets from the peak's start), run
	// through scripts/demo.sh in ChatDir: "kill cs-2", "start cs-2", "kill core-1"... A chaos run
	// keeps every correctness promise strict and judges latency against ChaosBudget instead.
	Chaos       []ChaosEvent
	ChaosBudget time.Duration

	AuthSecret []byte    // set when the cluster runs with CHAT_AUTH_SECRET: the sim mints tokens
	Log        io.Writer // progress lines; nil discards
}

// ChaosEvent is one failure: at peak start + At, run scripts/demo.sh Args...
type ChaosEvent struct {
	At   time.Duration `json:"at"`
	Args []string      `json:"args"`
}

// ParseChaos reads "10s:kill cs-2,20s:start cs-2" into events.
func ParseChaos(s string) ([]ChaosEvent, error) {
	var out []ChaosEvent
	for _, part := range strings.Split(s, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		at, cmd, ok := strings.Cut(part, ":")
		d, err := time.ParseDuration(at)
		if !ok || err != nil || len(strings.Fields(cmd)) == 0 {
			return nil, fmt.Errorf("bad chaos event %q (want <offset>:<demo.sh args>, e.g. 10s:kill cs-2)", part)
		}
		out = append(out, ChaosEvent{At: d, Args: strings.Fields(cmd)})
	}
	return out, nil
}

// SLO is what a real-time chat app promises, per user-visible moment. Latencies are p99 unless
// the name says otherwise; every target here is what Chat-class apps aim for on a healthy day.
type SLO struct {
	ConnectP99   time.Duration // HELLO → HELLO_OK, through the login storm
	AckP99       time.Duration // send due → ACK ("✓ sent")
	AckPeakP99   time.Duration // the same at peak
	DeliverP99   time.Duration // send due → on an online recipient's screen
	DeliverPeak  time.Duration // the same at peak (the big group included)
	CatchupP99   time.Duration // reconnected → every missed message on screen
	ReceiptP99   time.Duration // reader's READ → the sender sees "seen"
	RecallP99    time.Duration // recall due → gone from every online screen
	UploadP99    time.Duration // a file uploaded (hash, chunks, complete)
	Availability float64       // sends that end ACKed / sends attempted
	MaxLogErrors int           // ERROR lines across all nodes during the run
}

// DefaultSLO is the bar `chat sim` holds the cluster to unless flags say otherwise.
var DefaultSLO = SLO{
	ConnectP99:   time.Second,
	AckP99:       300 * time.Millisecond,
	AckPeakP99:   500 * time.Millisecond,
	DeliverP99:   500 * time.Millisecond,
	DeliverPeak:  time.Second,
	CatchupP99:   2 * time.Second,
	ReceiptP99:   time.Second,
	RecallP99:    time.Second,
	UploadP99:    2 * time.Second,
	Availability: 0.999,
	MaxLogErrors: 0,
}

func (c Config) withDefaults() Config {
	if len(c.CS) == 0 {
		c.CS = []string{"127.0.0.1:7001", "127.0.0.1:7002"}
	}
	if len(c.Cores) == 0 {
		c.Cores = []string{"http://127.0.0.1:8001", "http://127.0.0.1:8002"}
	}
	if len(c.Admin) == 0 {
		c.Admin = []string{"http://127.0.0.1:9101", "http://127.0.0.1:9102"}
	}
	if c.Users <= 0 {
		c.Users = 1000
	}
	if c.Seed == 0 {
		c.Seed = 1
	}
	def := func(d *time.Duration, v time.Duration) {
		if *d <= 0 {
			*d = v
		}
	}
	def(&c.Ramp, 20*time.Second)
	def(&c.Steady, 2*time.Minute)
	def(&c.Peak, time.Minute)
	def(&c.Cooldown, 30*time.Second)
	def(&c.OfflineMin, 5*time.Second)
	def(&c.OfflineMax, 40*time.Second)
	def(&c.Drain, 45*time.Second)
	// Zero means "the default"; a negative value switches the behaviour off (a test stack
	// without /media sets FileProb to -1).
	deff := func(f *float64, v float64) {
		if *f == 0 {
			*f = v
		}
		*f = max(*f, 0)
	}
	deff(&c.SteadyRate, 0.05) // one message every 20s while the app is open
	deff(&c.PeakRate, 0.2)
	deff(&c.ChurnPerMin, 0.05)
	deff(&c.StormShare, 0.3)
	deff(&c.ReadProb, 0.6)
	deff(&c.RecallProb, 0.01)
	deff(&c.FileProb, 0.01)
	if c.FileSize <= 0 {
		c.FileSize = 256 << 10
	}
	if c.PGDatabase == "" {
		c.PGDatabase = "chat"
	}
	if c.SLO == (SLO{}) {
		c.SLO = DefaultSLO
	}
	if c.ChaosBudget <= 0 {
		c.ChaosBudget = 10 * time.Second
	}
	if c.Log == nil {
		c.Log = io.Discard
	}
	c.DeskFlow = min(c.DeskFlow, c.Users/2)
	return c
}
