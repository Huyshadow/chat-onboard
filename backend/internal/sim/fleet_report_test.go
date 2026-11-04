package sim

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestFleetReportRequiresCompleteACKSamples(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
		ok   bool
	}{
		{"complete", `{"ok":true,"sends":322,"unacked":0,"ack_samples_complete":true,"ack":{"n":322,"p99_ms":130},"deliver":{"p99_ms":66},"history":{"missing":0}}`, true},
		{"old selective samples", `{"ok":true,"sends":322,"unacked":0,"ack":{"n":4,"p99_ms":130}}`, false},
		{"false completeness claim", `{"ok":true,"sends":322,"unacked":0,"ack_samples_complete":true,"ack":{"n":4,"p99_ms":130}}`, false},
		{"duplicated samples", `{"ok":true,"sends":322,"unacked":0,"ack_samples_complete":true,"ack":{"n":323,"p99_ms":130}}`, false},
		{"missing sends", `{"ok":true,"unacked":0,"ack_samples_complete":true,"ack":{"n":1,"p99_ms":130}}`, false},
		{"missing unacked", `{"ok":true,"sends":1,"ack_samples_complete":true,"ack":{"n":1,"p99_ms":130}}`, false},
		{"missing sample count", `{"ok":true,"sends":1,"unacked":0,"ack_samples_complete":true,"ack":{"p99_ms":130}}`, false},
		{"missing completeness flag", `{"ok":true,"sends":1,"unacked":0,"ack":{"n":1,"p99_ms":130}}`, false},
		{"no measured sends", `{"ok":true,"sends":0,"unacked":0,"ack_samples_complete":true,"ack":{"n":0,"p99_ms":130}}`, false},
		{"unacked sends", `{"ok":true,"sends":2,"unacked":1,"ack_samples_complete":true,"ack":{"n":1,"p99_ms":130}}`, false},
		{"malformed", `{"ok":true,"ack":`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "report.json")
			if err := os.WriteFile(path, []byte(tc.body), 0600); err != nil {
				t.Fatal(err)
			}
			out, err := os.Create(filepath.Join(dir, "fleet.log"))
			if err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command("true")
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			r := &runner{}
			report := r.waitDeskFlow(cmd, out, path)
			if report.OK != tc.ok {
				t.Fatalf("report OK=%v, want %v; exit error %q", report.OK, tc.ok, report.ExitErr)
			}
			if !tc.ok && report.ExitErr == "" {
				t.Fatal("rejected report should explain its invalid measurement")
			}
		})
	}
}

// TestFleetChaosLatencyIsEnforced prevents the fleet's slow recovery from being presented as
// a pass: chaos relaxes latency to its explicit budget, it does not disable the fleet SLOs.
func TestFleetChaosLatencyIsEnforced(t *testing.T) {
	for _, tc := range []struct {
		name    string
		latency float64
		pass    bool
	}{
		{"recovered", 9000, true}, {"over budget", 10001, false}, {"empty", 0, false}, {"overflow", 1e100, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := Config{Chaos: []ChaosEvent{{}}, ChaosBudget: 10 * time.Second}.withDefaults()
			rep := &Report{Counts: map[string]int64{}, DeskFlow: &DeskFlowReport{OK: true, AckP99: tc.latency, DelivP99: tc.latency}}
			found := 0
			for _, r := range judge(cfg, rep) {
				if strings.HasPrefix(r.Name, "DeskFlow: ") {
					found++
					if r.Pass != tc.pass {
						t.Fatalf("%s: latency=%v pass=%v want %v", r.Name, tc.latency, r.Pass, tc.pass)
					}
				}
			}
			if found != 2 {
				t.Fatalf("found %d fleet latency promises, want 2", found)
			}
		})
	}
}
