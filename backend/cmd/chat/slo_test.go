package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/huydang/backend/internal/platform/observability/metrics"
)

// snap builds a histogram snapshot with total events of which good were ≤ 500ms.
func snap(total, good int64) metrics.HistSnapshot {
	return metrics.HistSnapshot{Count: total, LE: map[string]int64{"500": good, "+Inf": total}}
}

// TestSLOBurnRate (ZL-M7 A13, handbook ch15 "why alert on burn rate rather than on CPU"): with a
// 99.9% target the budget is 0.1% bad events. 2% bad over the window is a 20× burn, a page;
// 0.05% bad is half the budget's pace, fine; an idle window judges nothing.
func TestSLOBurnRate(t *testing.T) {
	cases := []struct {
		before, after metrics.HistSnapshot
		burn          float64
		verdict       string
	}{
		{snap(1000, 1000), snap(2000, 1980), 20, "PAGE (fast"},
		{snap(0, 0), snap(10000, 9995), 0.5, "ok"},
		{snap(0, 0), snap(1000, 993), 7, "PAGE (slow"},
		{snap(5, 5), snap(5, 5), 0, "no traffic"},
	}
	for _, c := range cases {
		r, err := measureSLO(c.before, c.after, 500, 0.999)
		if err != nil {
			t.Fatal(err)
		}
		if (r.Burn-c.burn) > 0.01 || (c.burn-r.Burn) > 0.01 || !strings.HasPrefix(r.Verdict, c.verdict) {
			t.Errorf("Δ%d/%d: burn %.2f %q, want %.1f %q…", r.Good, r.Total, r.Burn, r.Verdict, c.burn, c.verdict)
		}
	}
	if _, err := measureSLO(snap(0, 0), snap(1, 1), 300, 0.999); err == nil {
		t.Error("a threshold between buckets was accepted")
	}
}

// debugVars serves /debug/vars whose ack_ms histogram advances by one step per request, like a
// live node taking traffic between the two samples `chat slo` takes.
func debugVars(t *testing.T, snaps ...metrics.HistSnapshot) string {
	t.Helper()
	var n atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/debug/vars" {
			http.NotFound(w, r)
			return
		}
		i := min(int(n.Add(1))-1, len(snaps)-1)
		json.NewEncoder(w).Encode(map[string]any{"cmdline": []string{"x"}, "ack_ms": snaps[i]})
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

// TestFetchHist: the histogram is read out of the node's /debug/vars among its other vars; a
// var the node doesn't export, a body that isn't JSON, and a dead node are three different
// errors, and the missing-var one names the URL and the var so the operator sees the typo.
func TestFetchHist(t *testing.T) {
	ctx := context.Background()
	url := debugVars(t, snap(10, 9))
	h, err := fetchHist(ctx, url, "ack_ms")
	if err != nil || h.Count != 10 || h.LE["500"] != 9 {
		t.Fatalf("fetchHist = %+v, %v", h, err)
	}
	if _, err := fetchHist(ctx, url, "send_ms"); err == nil || !strings.Contains(err.Error(), `has no histogram "send_ms"`) || !strings.Contains(err.Error(), url) {
		t.Fatalf("missing var: err = %v", err)
	}
	notJSON := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("<html>")) }))
	defer notJSON.Close()
	if _, err := fetchHist(ctx, notJSON.URL, "ack_ms"); err == nil {
		t.Error("a non-JSON body was accepted")
	}
	if _, err := fetchHist(ctx, "http://127.0.0.1:1", "ack_ms"); err == nil {
		t.Error("a dead node was accepted")
	}
}

// TestRunSLO (ZL-M7 A13): two samples 50ms apart where 2% of the 1000 new events were slow print
// the counts, the SLI line with a 20x burn, and the page verdict; an idle window prints no SLI
// line at all, only "no traffic".
func TestRunSLO(t *testing.T) {
	url := debugVars(t, snap(1000, 1000), snap(2000, 1980))
	var out bytes.Buffer
	if err := runSLO(context.Background(), []string{"--url", url, "--window", "50ms"}, &out); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"ack_ms over 50ms: 1000 events, 980 within 500ms", "burn rate 20.0×", "PAGE (fast burn"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("output lacks %q:\n%s", want, out.String())
		}
	}
	idle := debugVars(t, snap(5, 5))
	out.Reset()
	if err := runSLO(context.Background(), []string{"--url", idle, "--window", "10ms"}, &out); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out.String(), "SLI") || !strings.Contains(out.String(), "no traffic") {
		t.Errorf("idle output = %q", out.String())
	}
}

// TestRunSLOErrors: a target of 0 or 1 (division by zero in the burn rate), an unknown flag,
// an unreachable node, a threshold that is not a bucket, and cancellation mid-window each
// return an error rather than a verdict.
func TestRunSLOErrors(t *testing.T) {
	ok := debugVars(t, snap(1, 1))
	cases := map[string][]string{
		"target 0":      {"--url", ok, "--target", "0"},
		"target 1":      {"--url", ok, "--target", "1"},
		"unknown flag":  {"--bogus"},
		"dead node":     {"--url", "http://127.0.0.1:1", "--window", "1ms"},
		"bad threshold": {"--url", ok, "--threshold-ms", "300", "--window", "1ms"},
		"bad var":       {"--url", ok, "--var", "send_ms", "--window", "1ms"},
	}
	for name, args := range cases {
		if err := runSLO(context.Background(), args, &bytes.Buffer{}); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := runSLO(ctx, []string{"--url", ok, "--window", "1h"}, &bytes.Buffer{}); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("cancelled mid-window: err = %v, want the context error", err)
	}
}
