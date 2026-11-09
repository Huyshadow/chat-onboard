package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/huydang/backend/internal/platform/observability/metrics"
)

// sloReport is one `chat slo` measurement: over the window, how many events, how many were good
// (within the latency threshold), and how fast that spends the error budget.
type sloReport struct {
	Total, Good int64
	SLI         float64 // good / total
	Burn        float64 // (1 - SLI) / (1 - target): 1 = spending the budget exactly on schedule
	Verdict     string
}

// burnVerdict applies the multi-window burn-rate thresholds (handbook ch15, Google SRE workbook):
// a burn of 14.4 spends a 30-day budget in ~2 days (page now), 6 in 5 days (page), 1 exactly on
// schedule (ticket if it lasts). Alerting on burn rate instead of CPU pages on what users feel.
func burnVerdict(burn float64) string {
	switch {
	case burn >= 14.4:
		return "PAGE (fast burn: the 30-day budget is gone in ~2 days at this rate)"
	case burn >= 6:
		return "PAGE (slow burn: budget gone in ~5 days)"
	case burn >= 1:
		return "TICKET (spending faster than the budget allows)"
	}
	return "ok (within budget)"
}

// measureSLO computes the report from two snapshots of the same histogram.
func measureSLO(before, after metrics.HistSnapshot, thresholdMs int64, target float64) (sloReport, error) {
	key := strconv.FormatInt(thresholdMs, 10)
	if _, ok := after.LE[key]; !ok {
		return sloReport{}, fmt.Errorf("no bucket at %dms; use one of 1,2,5,10,20,50,100,200,500,1000,2000,5000", thresholdMs)
	}
	r := sloReport{Total: after.Count - before.Count, Good: after.LE[key] - before.LE[key]}
	if r.Total == 0 {
		r.Verdict = "no traffic in the window: nothing to judge (an SLO needs events)"
		return r, nil
	}
	r.SLI = float64(r.Good) / float64(r.Total)
	r.Burn = (1 - r.SLI) / (1 - target)
	r.Verdict = burnVerdict(r.Burn)
	return r, nil
}

// fetchHist reads one histogram var from a node's /debug/vars.
func fetchHist(ctx context.Context, url, name string) (metrics.HistSnapshot, error) {
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, url+"/debug/vars", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return metrics.HistSnapshot{}, err
	}
	defer resp.Body.Close()
	var vars map[string]json.RawMessage
	if err := json.NewDecoder(resp.Body).Decode(&vars); err != nil {
		return metrics.HistSnapshot{}, err
	}
	var h metrics.HistSnapshot
	if raw, ok := vars[name]; !ok || json.Unmarshal(raw, &h) != nil {
		return h, fmt.Errorf("%s has no histogram %q", url, name)
	}
	return h, nil
}

// runSLO is `chat slo` (ZL-M7 A13): sample a node's latency histogram twice, --window apart, and
// print the SLI ("share of ACKs within 500ms") and the error-budget burn rate for --target.
// Default: the ACK latency a CS measures, the latency users feel before the ✓.
func runSLO(ctx context.Context, args []string, out io.Writer) error {
	fs := flag.NewFlagSet("slo", flag.ContinueOnError)
	url := fs.String("url", "http://127.0.0.1:9101", "node whose /debug/vars to read (a CS --admin port, or a core)")
	name := fs.String("var", "ack_ms", "histogram: ack_ms (CS) or send_ms (core)")
	threshold := fs.Int64("threshold-ms", 500, "an event is good if it took at most this long")
	target := fs.Float64("target", 0.999, "SLO target, e.g. 0.999 = 99.9% of events good")
	window := fs.Duration("window", 30*time.Second, "how long to measure")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *target <= 0 || *target >= 1 {
		return fmt.Errorf("--target must be between 0 and 1")
	}
	before, err := fetchHist(ctx, *url, *name)
	if err != nil {
		return err
	}
	select {
	case <-time.After(*window):
	case <-ctx.Done():
		return ctx.Err()
	}
	after, err := fetchHist(ctx, *url, *name)
	if err != nil {
		return err
	}
	r, err := measureSLO(before, after, *threshold, *target)
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "%s over %s: %d events, %d within %dms\n", *name, *window, r.Total, r.Good, *threshold)
	if r.Total > 0 {
		fmt.Fprintf(out, "SLI %.4f vs target %.4f → burn rate %.1f×  p99 now ≤ %dms\n", r.SLI, *target, r.Burn, after.P99)
	}
	fmt.Fprintln(out, r.Verdict)
	return nil
}
