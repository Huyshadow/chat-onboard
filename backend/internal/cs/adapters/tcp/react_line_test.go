package tcp

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/observability/trace"
)

// lockedBuf is a bytes.Buffer the slog handler and the test can use from different goroutines.
type lockedBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuf) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuf) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// captureLogs sends slog's default logger (debug level, JSON) to a buffer until the test ends. It swaps a
// process global, so a test that uses it must not call t.Parallel.
func captureLogs(t *testing.T) *lockedBuf {
	t.Helper()
	buf := &lockedBuf{}
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return buf
}

// reactLine waits for the one react.batch record (the CS logs it as it queues the ACK, so the client may
// read the ACK a moment before it) and fails if there is none or more than one.
func reactLine(t *testing.T, buf *lockedBuf) map[string]any {
	t.Helper()
	var found []map[string]any
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		found = nil
		for _, line := range strings.Split(buf.String(), "\n") {
			var rec map[string]any
			if json.Unmarshal([]byte(line), &rec) == nil && rec["msg"] == "react.batch" {
				found = append(found, rec)
			}
		}
		if len(found) > 0 {
			break
		}
	}
	if len(found) != 1 {
		t.Fatalf("want one react.batch record, got %d in:\n%s", len(found), buf.String())
	}
	return found[0]
}

// traceCore is a stub core that keeps the traceparent of each /react_batch call and answers like
// newReactCore: OK, or RATE_LIMITED when the CS says the batch is over budget.
func traceCore(t *testing.T) (*httptest.Server, func() []string) {
	var mu sync.Mutex
	var tps []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/react_batch" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		mu.Lock()
		tps = append(tps, r.Header.Get(trace.Header))
		mu.Unlock()
		var in proto.ReactBatchMsg
		json.NewDecoder(r.Body).Decode(&in)
		out := proto.ReactAckBatchMsg{Conv: in.Conv, Status: proto.ReactStatusOK}
		if in.OverBudgetMs > 0 {
			out.Status, out.RetryAfterMs = proto.ReactStatusRateLimited, in.OverBudgetMs
		}
		json.NewEncoder(w).Encode(out)
	}))
	t.Cleanup(srv.Close)
	return srv, func() []string { mu.Lock(); defer mu.Unlock(); return append([]string(nil), tps...) }
}

// TestReactBatchLine: a batch over the device bucket leaves one react.batch line with its size, the ops
// (client_react_ids), who limited it, the retry wait and the two times, keyed by a trace id of 32 hex that
// is the very one the core received in the traceparent header (the core's react.applied carries it too, see
// the core's react_line_test). RATE_LIMITED is not routine, so the line is info.
func TestReactBatchLine(t *testing.T) {
	core, seen := traceCore(t)
	addr := startStubCS(t, core.URL, func(c *Config) { c.ReactRate, c.ReactBurst = 0.01, 1 })
	c := dial(t, addr, "alice", "phone")
	c.reactBatch(1, reactOps("w", 1)) // spends the one-op burst
	buf := captureLogs(t)
	if a := c.reactBatch(1, reactOps("x", 3)); a.Status != proto.ReactStatusRateLimited {
		t.Fatalf("over the bucket: %+v, want RATE_LIMITED", a)
	}
	rec := reactLine(t, buf)
	id, _ := rec["trace_id"].(string)
	if !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(id) {
		t.Fatalf("trace_id = %v, want 32 hex", rec["trace_id"])
	}
	if tps := seen(); len(tps) != 2 || trace.ID(tps[1]) != id {
		t.Errorf("core got traceparents %v, want the second to carry trace id %s", tps, id)
	}
	if rec["level"] != "INFO" || rec["status"] != "RATE_LIMITED" || rec["bucket"] != "device" || rec["conv"] != float64(1) ||
		rec["batch_n"] != float64(3) || rec["ops"] != "x-0,x-1,x-2" {
		t.Errorf("record = %v", rec)
	}
	if ra, _ := rec["retry_after_ms"].(float64); ra < 1 {
		t.Errorf("retry_after_ms = %v, want >= 1", rec["retry_after_ms"])
	}
	for _, k := range []string{"core_ms", "total_ms"} {
		if _, ok := rec[k].(float64); !ok {
			t.Errorf("%s = %v, want a number", k, rec[k])
		}
	}
	if line, _ := json.Marshal(rec); strings.Contains(string(line), "alice") {
		t.Errorf("the line names the user: %s", line)
	}
}

// TestReactBatchLineOKIsDebugWithCutOps: an OK batch is a debug line with no bucket, and a long batch's ops
// are cut at 20 with "+N" for the rest, so one tap storm cannot make one huge line.
func TestReactBatchLineOKIsDebugWithCutOps(t *testing.T) {
	core, _ := traceCore(t)
	addr := startStubCS(t, core.URL, func(c *Config) { c.ReactRate = -1 })
	c := dial(t, addr, "alice", "phone")
	buf := captureLogs(t)
	if a := c.reactBatch(1, reactOps("n", 25)); a.Status != proto.ReactStatusOK {
		t.Fatalf("ACK = %+v", a)
	}
	rec := reactLine(t, buf)
	var want []string
	for i := 0; i < 20; i++ {
		want = append(want, fmt.Sprintf("n-%d", i))
	}
	want = append(want, "+5")
	if rec["level"] != "DEBUG" || rec["status"] != "OK" || rec["bucket"] != "" || rec["batch_n"] != float64(25) ||
		rec["ops"] != strings.Join(want, ",") {
		t.Errorf("record = %v, want DEBUG OK, no bucket, 25 ops cut at 20", rec)
	}
}

// TestReactBatchLineCoreDownIsInfo: with the core unreachable the batch is answered RETRY; the line says so
// at info level, and the failed call still has its core_ms.
func TestReactBatchLineCoreDownIsInfo(t *testing.T) {
	down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/react_batch" {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(down.Close)
	addr := startStubCS(t, down.URL, func(c *Config) { c.ReactRate = -1 })
	c := dial(t, addr, "alice", "phone")
	buf := captureLogs(t)
	if a := c.reactBatch(1, reactOps("d", 1)); a.Status != proto.ReactStatusRetry {
		t.Fatalf("ACK = %+v, want RETRY", a)
	}
	rec := reactLine(t, buf)
	if rec["level"] != "INFO" || rec["status"] != "RETRY" || rec["bucket"] != "" || rec["batch_n"] != float64(1) {
		t.Errorf("record = %v, want INFO RETRY, no bucket", rec)
	}
}

// TestReactBatchLineLogsOverBudget (react observability): the react.batch line carries `over_budget_ms`, the very
// value the CS forwards to the core (0 for a batch within budget): the bucket's wait when the device or the account
// was over, which is what tells a reader that the core's RATE_LIMITED was decided here, not by the core.
func TestReactBatchLineLogsOverBudget(t *testing.T) {
	rc := newReactCore(t)
	addr := startStubCS(t, rc.srv.URL, func(c *Config) { c.ReactRate, c.ReactBurst = 0.01, 1 })
	c := dial(t, addr, "alice", "phone")
	buf := captureLogs(t)
	c.reactBatch(1, reactOps("w", 1)) // within the one-op burst
	if rec := reactLine(t, buf); rec["over_budget_ms"] != float64(0) {
		t.Errorf("within budget: over_budget_ms = %v, want 0", rec["over_budget_ms"])
	}
	buf = captureLogs(t)
	c.reactBatch(1, reactOps("x", 3)) // over: the CS asks the core to decide
	rec := reactLine(t, buf)
	seen := rc.seen()
	if len(seen) != 2 || seen[1].OverBudgetMs < 1 {
		t.Fatalf("core saw %+v, want the second batch over budget", seen)
	}
	if rec["over_budget_ms"] != float64(seen[1].OverBudgetMs) {
		t.Errorf("over_budget_ms = %v, want the %d the core received", rec["over_budget_ms"], seen[1].OverBudgetMs)
	}
}
