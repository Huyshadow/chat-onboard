package trace

import (
	"context"
	"testing"
)

// TestChildKeepsTheTrace (ZL-M7 A19): every hop gets a new span id but the same trace id, which
// is what lets one grep follow a message across four processes.
func TestChildKeepsTheTrace(t *testing.T) {
	tp := New()
	id := ID(tp)
	if len(id) != 32 {
		t.Fatalf("New() = %q, not a traceparent", tp)
	}
	c := Child(tp)
	if ID(c) != id || c == tp {
		t.Fatalf("child %q of %q: want the same trace id and a new span", c, tp)
	}
	if ID(Child("garbage")) == "" {
		t.Fatal("an invalid parent must start a fresh trace, not lose tracing")
	}
	if From(With(context.Background(), tp)) != tp || From(context.Background()) != "" {
		t.Fatal("context round trip")
	}
}
