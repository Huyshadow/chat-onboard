// Package metrics holds the process's counters (ZL-M6, audit "Operability gaps"). They are
// stdlib expvar variables, served as JSON at /debug/vars on the core port and on a CS's --admin
// port: no dependency, nothing to run, and `curl` is the dashboard.
//
// They follow the RED shape where it fits: Rate and Errors of sends by result code, Duration of
// fan-outs as a sum and a count (average = sum / count), plus the few gauges that explain an
// incident at a glance: fan-outs in flight, partitions owned, outbox backlog, open sockets.
//
// expvar names are process-global, which suits this binary: one process runs one role.
package metrics

import (
	"expvar"
	"math"
	"runtime"
	"runtime/debug"
	"sync"
	"time"
)

var (
	// Sends counts SEND answers by result: "ok" or the ERROR code.
	Sends = expvar.NewMap("sends")
	// FanoutInflight is how many background fan-outs are running now.
	FanoutInflight = expvar.NewInt("fanout_inflight")
	// FanoutSpilled counts fan-outs skipped because the bulkhead was full (the sweeper delivers them).
	FanoutSpilled = expvar.NewInt("fanout_spilled")
	// FanoutMsSum and FanoutCount give the mean fast-path fan-out latency.
	FanoutMsSum = expvar.NewInt("fanout_ms_sum")
	// FanoutCount: see FanoutMsSum.
	FanoutCount = expvar.NewInt("fanout_count")
	// SyncPagesCut counts SYNC pages cut by the byte budget (ZL-M6 WP1).
	SyncPagesCut = expvar.NewInt("sync_pages_cut")
	// PumpRetries and DeliveryRetries count kafka-mode retries after an outage.
	PumpRetries = expvar.NewInt("pump_retries")
	// DeliveryRetries: see PumpRetries.
	DeliveryRetries = expvar.NewInt("delivery_retries")
	// CSOutboxFull counts sockets cut because their outbox filled up (a client too slow to read).
	CSOutboxFull = expvar.NewInt("cs_outbox_full")
	// CSMaxConnsRejects counts sockets refused at the MaxConns cap.
	CSMaxConnsRejects = expvar.NewInt("cs_maxconns_rejects")
	// CSResubscribes counts delivery-channel re-subscriptions (each one closes every socket).
	CSResubscribes = expvar.NewInt("cs_resubscribes")
	// ReceiptsShed counts receipt notifications dropped because the receipt bulkhead was full:
	// load shedding on purpose (receipts are best-effort; the SYNC snapshot repairs them).
	ReceiptsShed = expvar.NewInt("receipts_shed")
	// ReceiptSenderLoads counts Postgres lookups of "who sent the messages in this range" for
	// receipts; one per range, however many readers ask (router.senderCache).
	ReceiptSenderLoads = expvar.NewInt("receipt_sender_loads")
	// RateLimited counts SENDs refused by the per-device rate limit (ZL-M6 WP10).
	RateLimited = expvar.NewInt("rate_limited")
	// BreakerOpen counts calls skipped because a peer's circuit breaker was open (ZL-M6 WP5).
	BreakerOpen = expvar.NewInt("breaker_open")
	// RetryBudgetExhausted counts CS calls that stopped failing over because retries already
	// used their 10% share (ZL-M7 A14): non-zero means every core is struggling at once.
	RetryBudgetExhausted = expvar.NewInt("retry_budget_exhausted")
	// SyncFromReplica and SyncPrimaryFallback count SYNC pages served by the read replica, and
	// pages re-read from the primary because the replica was behind or down (ZL-M8).
	SyncFromReplica     = expvar.NewInt("sync_from_replica")
	SyncPrimaryFallback = expvar.NewInt("sync_primary_fallback")
)

// ObserveFanout records one finished fan-out of duration d.
func ObserveFanout(d time.Duration) {
	FanoutMsSum.Add(d.Milliseconds())
	FanoutCount.Add(1)
}

// gauges holds each gauge's current function; expvar sees one stable wrapper per name.
var gauges sync.Map

// Gauge publishes a value computed on every read of /debug/vars, such as the number of
// partitions owned. Calling it again with the same name replaces the function: expvar itself
// panics on a duplicate name, and a test may start a role twice in one process.
func Gauge(name string, f func() any) {
	if _, loaded := gauges.Swap(name, f); !loaded {
		expvar.Publish(name, expvar.Func(func() any {
			g, _ := gauges.Load(name)
			return g.(func() any)()
		}))
	}
}

// runtimeStats is the "runtime" var (ZL-M7 A5, handbook ch04): the numbers to read before
// opening a profiler. expvar's own "memstats" has everything but is 3 KB of JSON; this is the
// handful that answer "is it leaking goroutines, is it near its memory limit, is GC pausing it".
// gomemlimit_mb is -1 when no GOMEMLIMIT is set: in a container, the Go heap then grows until
// the cgroup OOM-kills the process instead of the GC working harder first.
func runtimeStats() any {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	limit := debug.SetMemoryLimit(-1)
	limitMB := int64(-1)
	if limit != math.MaxInt64 {
		limitMB = limit >> 20
	}
	return map[string]any{
		"goroutines":       runtime.NumGoroutine(),
		"gomaxprocs":       runtime.GOMAXPROCS(0),
		"gomemlimit_mb":    limitMB,
		"heap_alloc_mb":    m.HeapAlloc >> 20,
		"sys_mb":           m.Sys >> 20,
		"num_gc":           m.NumGC,
		"last_gc_pause_us": m.PauseNs[(m.NumGC+255)%256] / 1000,
	}
}

func init() { expvar.Publish("runtime", expvar.Func(runtimeStats)) }
