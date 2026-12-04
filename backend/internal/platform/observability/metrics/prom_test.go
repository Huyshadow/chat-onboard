package metrics

import (
	"expvar"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// scrape runs the handler once and returns the body, the way Prometheus would fetch it.
func scrape(t *testing.T) string {
	t.Helper()
	rec := httptest.NewRecorder()
	Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/plain") {
		t.Errorf("Content-Type = %q, want the Prometheus text type", ct)
	}
	return rec.Body.String()
}

// resetHist zeroes a histogram. The vars are process-global and other tests in this package
// (TestReactVarsPublished) observe into them first, so a test that asserts exact counts starts
// from zero instead of depending on the order the tests run in.
func resetHist(h *Histogram) {
	for i := range h.counts {
		h.counts[i].Store(0)
	}
	h.sumMs.Store(0)
}

// TestPromMapAndHistogram (reaction observability): a Map var becomes name{key="k"} v and a
// Histogram becomes the _bucket / _sum / _count trio, so a dashboard can run
// histogram_quantile over react_ack_ms without any client library.
func TestPromMapAndHistogram(t *testing.T) {
	ReactRateLimited.Init()
	resetHist(ReactAckLatency)
	ReactRateLimited.Add("device", 2)
	ReactAckLatency.Observe(30 * time.Millisecond)
	out := scrape(t)
	for _, want := range []string{
		"# TYPE react_rate_limited gauge\n",
		`react_rate_limited{key="device"} 2` + "\n",
		"# TYPE react_ack_ms histogram\n",
		`react_ack_ms_bucket{le="20"} 0` + "\n",
		// le is cumulative: the 30 ms sample is in every bucket from 50 up.
		`react_ack_ms_bucket{le="50"} 1` + "\n",
		`react_ack_ms_bucket{le="5000"} 1` + "\n",
		`react_ack_ms_bucket{le="+Inf"} 1` + "\n",
		"react_ack_ms_sum 30\n",
		"react_ack_ms_count 1\n",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
}

// TestPromIntFloatAndFunc: Int and Float are gauges, an expvar.Func that returns a map of numbers
// (the "runtime" var, Gauge funcs) becomes one gauge per key, and the rest (memstats, cmdline,
// non-numeric map entries) is skipped without failing the scrape.
func TestPromIntFloatAndFunc(t *testing.T) {
	// expvar names are global and cannot be published twice, so a repeat run (-count=N) reuses them.
	if expvar.Get("prom_test_int") == nil {
		expvar.NewInt("prom_test_int")
		expvar.NewFloat("prom_test_float")
		expvar.NewString("prom_test_string")
	}
	expvar.Get("prom_test_int").(*expvar.Int).Set(7)
	expvar.Get("prom_test_float").(*expvar.Float).Set(1.5)
	expvar.Get("prom_test_string").(*expvar.String).Set("not a number")
	Gauge("prom_test-gauge", func() any {
		return map[string]any{"a": 3, "b": int64(4), "c": uint64(5), "bad key!": 1.25, "text": "no", "nested": map[string]any{"x": 1}}
	})
	out := scrape(t)
	for _, want := range []string{
		"# TYPE prom_test_int gauge\nprom_test_int 7\n",
		"prom_test_float 1.5\n",
		"prom_test_gauge_a 3\n",
		"prom_test_gauge_b 4\n",
		"prom_test_gauge_c 5\n",
		"prom_test_gauge_bad_key_ 1.25\n",
		"runtime_goroutines ",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	for _, bad := range []string{"memstats", "cmdline", "prom_test_string", "prom_test_gauge_text", "prom_test_gauge_nested"} {
		if strings.Contains(out, bad) {
			t.Errorf("output must skip %q\n%s", bad, out)
		}
	}
}

// TestPromDeterministic: two scrapes of an idle process are byte-identical apart from the
// runtime gauges that move on their own, because every family and label is written in sorted order.
func TestPromDeterministic(t *testing.T) {
	ReactAcks.Add("OK", 1)
	ReactAcks.Add("RETRY", 1)
	ReactAcks.Add("RATE_LIMITED", 1)
	strip := func(s string) string {
		var keep []string
		for _, l := range strings.Split(s, "\n") {
			if !strings.Contains(l, "runtime_") {
				keep = append(keep, l)
			}
		}
		return strings.Join(keep, "\n")
	}
	a, b := strip(scrape(t)), strip(scrape(t))
	if a != b {
		t.Fatalf("two scrapes differ:\n%s\n---\n%s", a, b)
	}
	// Byte order: "OK" < "RATE_LIMITED" < "RETRY" ("RA" sorts before "RE").
	i, j, k := strings.Index(a, `react_acks{key="OK"}`), strings.Index(a, `react_acks{key="RATE_LIMITED"}`), strings.Index(a, `react_acks{key="RETRY"}`)
	if !(i >= 0 && i < j && j < k) {
		t.Errorf("react_acks labels not sorted: OK@%d RATE_LIMITED@%d RETRY@%d", i, j, k)
	}
}
