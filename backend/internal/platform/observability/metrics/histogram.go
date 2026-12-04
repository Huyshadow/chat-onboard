package metrics

import (
	"expvar"
	"strconv"
	"sync/atomic"
	"time"
)

// bounds are the histogram bucket upper limits in ms (ZL-M7 A13). Fixed and shared: a dashboard
// or `chat slo` can always read "how many were ≤ 500ms" from the same keys.
var bounds = []int64{1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000}

// Histogram counts latencies into buckets (handbook ch15: "p99 reveals tail behaviour hidden by
// averages"). The sum/count pairs ZL-M6 published give only a mean, which a few slow requests
// barely move. Counts are cumulative-free (one count per bucket) and lock-free.
type Histogram struct {
	counts [13]atomic.Int64 // one per bound, plus +Inf
	sumMs  atomic.Int64
}

// NewHistogram publishes a histogram on /debug/vars under name.
func NewHistogram(name string) *Histogram {
	h := &Histogram{}
	expvar.Publish(name, expvar.Func(func() any { return h.Snapshot() }))
	return h
}

// Observe records one latency.
func (h *Histogram) Observe(d time.Duration) {
	ms := d.Milliseconds()
	i := 0
	for i < len(bounds) && ms > bounds[i] {
		i++
	}
	h.counts[i].Add(1)
	h.sumMs.Add(ms)
}

// HistSnapshot is a histogram as /debug/vars shows it. LE maps "≤ N ms" to how many requests
// took at most N ms (cumulative, the Prometheus convention), so an SLI like "share of ACKs
// within 500ms" is LE["500"] / Count.
type HistSnapshot struct {
	Count int64            `json:"count"`
	SumMs int64            `json:"sum_ms"`
	LE    map[string]int64 `json:"le"`
	P50   int64            `json:"p50_ms"`
	P99   int64            `json:"p99_ms"`
}

// Snapshot reads the counts. The percentiles are upper bucket bounds: "p99 ≤ 200ms", the
// resolution a bucketed histogram can honestly give.
func (h *Histogram) Snapshot() HistSnapshot {
	s := HistSnapshot{SumMs: h.sumMs.Load(), LE: map[string]int64{}}
	var raw [13]int64
	for i := range raw {
		raw[i] = h.counts[i].Load()
		s.Count += raw[i]
	}
	cum := int64(0)
	for i, b := range bounds {
		cum += raw[i]
		s.LE[strconv.FormatInt(b, 10)] = cum
		if s.P50 == 0 && s.Count > 0 && cum*2 >= s.Count {
			s.P50 = b
		}
		if s.P99 == 0 && s.Count > 0 && cum*100 >= s.Count*99 {
			s.P99 = b
		}
	}
	s.LE["+Inf"] = s.Count
	if s.Count > 0 && s.P99 == 0 {
		s.P99 = -1 // beyond the last bucket
	}
	if s.Count > 0 && s.P50 == 0 {
		s.P50 = -1
	}
	return s
}

var (
	// AckLatency is SEND frame read → ACK queued, measured on the CS: the latency a user feels
	// before the ✓ (core call, forward, Postgres commit). The SLI of `chat slo`.
	AckLatency = NewHistogram("ack_ms")
	// SendLatency is the core's own handling of POST /send (authorize → sequence → commit).
	SendLatency = NewHistogram("send_ms")
	// ReactAckLatency is REACT frame read → REACT_ACK_BATCH queued, measured on the CS.
	ReactAckLatency = NewHistogram("react_ack_ms")
	// ReactPullLatency is the core's handling of GET /reacts/log (the name is the pull's it replaced).
	ReactPullLatency = NewHistogram("react_pull_ms")
	// ReactHeldLatency is the core's held-count read inside a REACT message transaction (see ReactHeldRows).
	ReactHeldLatency = NewHistogram("react_held_ms")
)
