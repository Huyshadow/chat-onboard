package sim

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"
	"time"
)

const simGolden = "../../../docs/qa/fixtures/clean-architecture/sim-report.golden.json"

// fixedReport is a Report with every field set, built from constants so its JSON never changes
// unless the report's shape does.
func fixedReport() Report {
	t0 := time.Date(2026, 11, 4, 14, 34, 6, 25215000, time.FixedZone("", 7*3600))
	sum := func(n int, p50 time.Duration) Summary {
		return Summary{N: n, P50: p50, P95: 2 * p50, P99: 3 * p50, Max: 4 * p50}
	}
	return Report{
		Started:  t0,
		Duration: 90 * time.Second,
		Run:      "fixed",
		Config:   map[string]any{"users": 100, "cs": 2, "ramp": "10s", "seed": 7, "auth": true},
		Graph:    graphStats{Users: 100, OneToOne: 40, Groups: 10, BigGroup: 25, AvgConvs: 3, Members: 300, ConvFirst: 8776460000},
		Phases: []phase{
			{Name: "ramp", From: t0, To: t0.Add(10 * time.Second), Rate: 0.5},
			{Name: "steady", From: t0.Add(10 * time.Second), To: t0.Add(70 * time.Second), Rate: 1},
		},
		Latency: map[string]map[string]Summary{
			"ack":     {"ramp": sum(10, time.Millisecond), "steady": sum(60, 2*time.Millisecond)},
			"deliver": {"steady": sum(60, 3*time.Millisecond)},
		},
		Counts:     map[string]int64{"sent": 70, "acked": 70},
		ErrorCodes: map[string]int64{"rate_limited": 2},
		Errors:     []string{"one error"},
		Nodes:      map[string]int64{"cs-a": 50, "cs-b": 50},
		Check: Check{LogRows: 70, Acked: 70, AckedNotInLog: 0, Unacked: 0, Owed: 140, MissingAtDrain: 1, Lost: 0,
			Sample: []string{"conv 1 seq 2"}, OutboxLeft: 0, OK: true},
		Vars: map[string]map[string]float64{"core": {"sends": 70}},
		Logs: LogAudit{Files: []string{"core.log"}, Lines: 12, ByLevel: map[string]int64{"INFO": 12},
			Messages: map[string]int64{"WARN core: slow": 1}, Panics: 0, Races: 0, Samples: []string{"WARN core: slow"}},
		Machine:  []string{"core  cpu 1%  mem 10MiB"},
		DeskFlow: &DeskFlowReport{Ran: true, ExitErr: "none", Raw: json.RawMessage(`{"ok":true}`), OK: true, AckP99: 130, DelivP99: 66, Missing: 0},
		Chaos:    []string{"kill cs-a"},
		SLOs:     []SLOResult{{Name: "ack p99", Target: "< 500ms", Actual: "6ms", Pass: true}},
		OK:       true,
	}
}

// TestReportJSONStable pins the shape of the JSON `chat sim` writes, the same way the load
// report is pinned by load-baseline.json. The golden was produced by this Report type before
// the package moved to internal/tools/sim, so it also proves the move changed nothing.
func TestReportJSONStable(t *testing.T) {
	want, err := os.ReadFile(simGolden)
	if err != nil {
		t.Fatal(err)
	}
	got, err := json.MarshalIndent(fixedReport(), "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, bytes.TrimRight(want, "\n")) {
		t.Fatalf("Report no longer marshals to the golden shape\ngot:\n%s\nwant:\n%s", got, want)
	}
	var back Report
	dec := json.NewDecoder(bytes.NewReader(want))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&back); err != nil {
		t.Fatalf("the golden no longer fits Report: %v", err)
	}
}

// TestReportJSONOptionalKeys: the optional keys vanish when empty.
func TestReportJSONOptionalKeys(t *testing.T) {
	b, err := json.Marshal(Report{})
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"errors", "machine", "deskflow", "chaos"} {
		if _, ok := m[k]; ok {
			t.Errorf("an empty report still writes %q", k)
		}
	}
	for _, k := range []string{"started", "duration_ns", "run", "config", "graph", "phases", "latency", "counts", "error_codes", "sessions_per_node", "check", "vars_delta", "logs", "slos", "ok"} {
		if _, ok := m[k]; !ok {
			t.Errorf("an empty report does not write %q", k)
		}
	}
}
