package store

import (
	"context"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
)

// recall builds alice's (phone) recall of seq ref in conv 1, to be stored at seq.
func recall(seq, ref int64, clientID string) NewMessage {
	m := msg(seq, 1, clientID)
	m.Body, m.Kind, m.RefSeq = "", proto.KindRecall, ref
	return m
}

// TestClaimStaleCarriesRecall (Review Focus #2): when the sweeper delivers a recall, the
// message it hands to fan-out must still say kind recall / ref_seq, and the original must
// arrive blank and marked, or receivers would show an empty normal message.
func TestClaimStaleCarriesRecall(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "o-1")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.Append(ctx, recall(2, 1, "r-1")); err != nil {
		t.Fatal(err)
	}
	got := map[int64]proto.Message{}
	if _, err := st.ClaimStale(ctx, 0, 10, func(m proto.Message) error { got[m.Seq] = m; return nil }); err != nil {
		t.Fatal(err)
	}
	if ev := got[2]; ev.Kind != proto.KindRecall || ev.RefSeq != 1 {
		t.Fatalf("swept event = %+v, want kind recall ref 1", ev)
	}
	if o := got[1]; !o.Recalled || o.Body != "" {
		t.Fatalf("swept original = %+v, want recalled and blank", o)
	}
}
