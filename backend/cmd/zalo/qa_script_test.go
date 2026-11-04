package main

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

// TestQADemoStartup checks the QA wrapper with a healthy, verbose status producer and with
// a failed startup: neither SIGPIPE nor the trailing sleep may hide the real outcome.
func TestQADemoStartup(t *testing.T) {
	data, err := os.ReadFile("../../scripts/qa.sh")
	if err != nil {
		t.Fatal(err)
	}
	var definition string
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "demo_up()") {
			definition = line
		}
	}
	if definition == "" {
		t.Fatal("demo_up definition missing")
	}
	for _, tc := range []struct {
		name, demo string
		wantOK     bool
	}{
		{"healthy", `if [[ $1 == status ]]; then echo 'cs-1 up'; for ((i=0;i<20000;i++)); do echo details; done; else echo 'unexpected duplicate startup' >&2; return 7; fi`, true},
		{"startup failure", `if [[ $1 == status ]]; then echo 'cs-1 down'; else return 7; fi`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd := exec.Command("bash", "-c", "set -o pipefail\nfunction scripts/demo.sh { "+tc.demo+"; }\nfunction sleep { :; }\n"+definition+"\ndemo_up")
			out, err := cmd.CombinedOutput()
			if (err == nil) != tc.wantOK || strings.Contains(string(out), "unexpected duplicate startup") {
				t.Fatalf("startup result %v, want success=%v; output: %s", err, tc.wantOK, out)
			}
		})
	}
}
