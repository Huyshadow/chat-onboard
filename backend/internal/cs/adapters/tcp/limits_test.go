package tcp

import (
	"testing"

	appsession "github.com/huydang/backend/internal/cs/application/session"
)

// TestLimitsAreTheEffectiveOnes: the limit.config line logs what the buckets really use, so a zero
// flag shows as its default and a negative rate (limits off) stays negative.
func TestLimitsAreTheEffectiveOnes(t *testing.T) {
	got := New(Config{ReactRate: -1}).Limits()
	want := map[string]float64{
		"send_rate": appsession.DefaultSendRate, "send_burst": appsession.DefaultSendBurst,
		"react_rate": -1, "react_burst": appsession.DefaultReactBurst,
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("Limits()[%q] = %v; want %v (all: %v)", k, got[k], v, got)
		}
	}
}
