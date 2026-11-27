package tcp

import (
	"encoding/json"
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
	if application.MaxBatch != proto.MaxBatchMsgs || application.MaxBatchBytes != proto.MaxBatchBytes {
		t.Fatalf("batch limits %d/%d != contract %d/%d", application.MaxBatch, application.MaxBatchBytes, proto.MaxBatchMsgs, proto.MaxBatchBytes)
	}
	for _, p := range [][2]string{{application.AckOK, proto.AckOK}, {application.AckDup, proto.AckDup}, {application.AckRejected, proto.AckRejected},
		{application.BatchRateLimit, proto.BatchRateLimit}, {application.BatchRetry, proto.BatchRetry}} {
		if p[0] != p[1] {
			t.Fatalf("ACK_BATCH status %q != contract %q", p[0], p[1])
		}
	}
	// An ACK_BATCH frame reaches the engine as one AckBatch event with every field.
	h := &recorder{}
	c := New(Config{}, nil)
	c.Bind(h)
	c.onFrame(proto.AckBatch, []byte(`{"conv_id":7,"items":[{"client_msg_id":"a","status":"ok","server_msg_id":"s","server_id":3,"ts":9,"pts":41,"pts_count":1},{"client_msg_id":"b","status":"rejected","code":"id_reused"}]}`))
	c.onFrame(proto.AckBatch, []byte(`{"conv_id":7,"status":"rate_limited","retry_after_ms":9}`))
	if len(h.got) != 2 {
		t.Fatalf("events = %+v, want 2", h.got)
	}
	a, b := h.got[0].(application.AckBatch), h.got[1].(application.AckBatch)
	if a.ConvID != 7 || len(a.Items) != 2 || a.Items[0] != (application.AckItem{ClientMsgID: "a", Status: "ok", ServerMsgID: "s", ServerID: 3, TS: 9, Pts: 41, PtsCount: 1}) ||
		a.Items[1] != (application.AckItem{ClientMsgID: "b", Status: "rejected", Code: "id_reused"}) {
		t.Fatalf("verdicts = %+v", a)
	}
	if b.ConvID != 7 || b.Status != "rate_limited" || b.RetryAfterMs != 9 || len(b.Items) != 0 {
		t.Fatalf("rate limited = %+v", b)
	}
}

// TestItemBytesIsTheWireSize: the engine sizes a batch with ItemBytes; it must be exactly the JSON
// encoding of the SEND_BATCH item the server measures, or a batch the engine thinks fits could be
// refused whole.
func TestItemBytesIsTheWireSize(t *testing.T) {
	for _, m := range []application.PendingMessage{
		{ConvID: 1, ClientMsgID: "c-1", Body: "chào <b>&</b> \"quoted\""},
		{ConvID: 1, ClientMsgID: "c-2", Kind: "recall", RefSeq: 4},
		{ConvID: 1, ClientMsgID: "c-3", Sealed: []byte{0, 1, 2, 255}, Attachment: &chat.Attachment{MediaID: "m", Name: "a.txt", Size: 3, Mime: "text/plain", SHA256: "h"}},
	} {
		b, _ := json.Marshal(ToSendItem(m))
		if got := application.ItemBytes(m); got != len(b) {
			t.Fatalf("ItemBytes(%+v) = %d, wire = %d", m, got, len(b))
		}
	}
}

type recorder struct{ got []application.Event }

func (r *recorder) Handle(ev application.Event) { r.got = append(r.got, ev) }
