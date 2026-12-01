package tcp

import (
	"fmt"
	"slices"
	"testing"

	"github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
)

// TestDialOrderRing (ZL-M7 A11): with --cs-pick ring every device has one stable home CS and
// the full list as fallback; without it the order is exactly what the user typed.
func TestDialOrderRing(t *testing.T) {
	addrs := []string{"a:1", "b:1", "c:1"}
	if got := dialOrder(Config{Addrs: addrs}); !slices.Equal(got, addrs) {
		t.Fatalf("default order = %v, want as given", got)
	}
	o := Config{Addrs: addrs, RingPick: true, User: "alice", Device: "phone"}
	first, again := dialOrder(o), dialOrder(o)
	if !slices.Equal(first, again) || len(first) != 3 {
		t.Fatalf("ring order not stable or incomplete: %v / %v", first, again)
	}
	homes := map[string]bool{}
	for i := range 50 {
		homes[dialOrder(Config{Addrs: addrs, RingPick: true, User: fmt.Sprint("u", i), Device: "d"})[0]] = true
	}
	if len(homes) != 3 {
		t.Fatalf("50 users landed on %d CS nodes, want all 3 used", len(homes))
	}
}

// TestEngineConstantsMatchTheContract: the engine (an application package) cannot import the
// contract, so it repeats a few wire values. They must not drift apart.
func TestEngineConstantsMatchTheContract(t *testing.T) {
	if chat.UpdateMessage != proto.UpdateMessage || chat.UpdateRecall != proto.UpdateRecall {
		t.Fatalf("update kinds %q/%q != contract %q/%q", chat.UpdateMessage, chat.UpdateRecall, proto.UpdateMessage, proto.UpdateRecall)
	}
	if application.KindRecall != proto.KindRecall {
		t.Fatalf("KindRecall %q != contract %q", application.KindRecall, proto.KindRecall)
	}
	// The codes are unexported in the engine; the behaviour test is that an ERROR frame with each
	// contract code reaches the engine as a SendFailed carrying that exact string.
	h := &recorder{}
	c := New(Config{}, nil)
	c.Bind(h)
	for _, code := range []string{proto.CodeRetry, proto.CodeOutOfOrder, proto.CodeRateLimited} {
		c.onFrame(proto.Error, []byte(fmt.Sprintf(`{"code":%q,"ref":"r","expect":4,"retry_after_ms":9}`, code)))
	}
	want := []application.Event{
		application.SendFailed{Ref: "r", Code: "retry", Expect: 4, RetryAfterMs: 9},
		application.SendFailed{Ref: "r", Code: "out_of_order", Expect: 4, RetryAfterMs: 9},
		application.SendFailed{Ref: "r", Code: "rate_limited", Expect: 4, RetryAfterMs: 9},
	}
	if !slices.Equal(h.got, want) {
		t.Fatalf("events = %+v, want %+v", h.got, want)
	}
}

type recorder struct{ got []application.Event }

func (r *recorder) Handle(ev application.Event) { r.got = append(r.got, ev) }
