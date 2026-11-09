package load

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"
	"time"
)

const loadBaseline = "../../../docs/qa/fixtures/clean-architecture/load-baseline.json"

// TestReportJSONStable pins the shape of the JSON `chat load` writes, so runs stay comparable
// across refactors. The baseline is a real run; decoding it with unknown fields refused proves no
// key was renamed or dropped, and writing it back the way `chat load` does proves nothing was
// added, reordered or reformatted.
func TestReportJSONStable(t *testing.T) {
	want, err := os.ReadFile(loadBaseline)
	if err != nil {
		t.Fatal(err)
	}
	var rep Report
	dec := json.NewDecoder(bytes.NewReader(want))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&rep); err != nil {
		t.Fatalf("the baseline no longer fits Report: %v", err)
	}
	got, err := json.MarshalIndent(rep, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, bytes.TrimRight(want, "\n")) {
		t.Fatalf("Report no longer marshals to the baseline shape\ngot:\n%s\nwant:\n%s", got, want)
	}
}

// TestReportJSONOptionalKeys covers the keys the baseline run left out: they are omitted when
// empty and written under their fixed names when set.
func TestReportJSONOptionalKeys(t *testing.T) {
	keys := func(v any) map[string]bool {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		var m map[string]json.RawMessage
		if err := json.Unmarshal(b, &m); err != nil {
			t.Fatal(err)
		}
		out := map[string]bool{}
		for k := range m {
			out[k] = true
		}
		return out
	}
	empty := keys(StepReport{})
	for _, k := range []string{"errors", "dropped", "machine", "why", "clock_drift_ns"} {
		if empty[k] {
			t.Errorf("an empty step still writes %q", k)
		}
	}
	full := keys(StepReport{Errors: map[string]int64{"x": 1}, Dropped: 1, Machine: []string{"m"}, Why: "w", ClockDrift: time.Nanosecond})
	for _, k := range []string{"errors", "dropped", "machine", "why", "clock_drift_ns"} {
		if !full[k] {
			t.Errorf("a populated step does not write %q", k)
		}
	}
	if keys(Report{})["clock_drift_ns"] {
		t.Error("an empty report still writes clock_drift_ns")
	}
}
