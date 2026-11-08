package store

import (
	"context"
	"strings"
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

// TestSendersIn (decision 16): the people a receipt for (from, to] concerns are the distinct
// senders of normal messages there, minus the reader. A recall row adds nobody; a recalled
// original keeps kind 'msg', so its sender still counts.
func TestSendersIn(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	in2 := func(seq int64, user, id string) NewMessage {
		return NewMessage{ConvID: 2, Seq: seq, Epoch: 1, Partition: 2, SenderUser: user,
			SenderDevice: "pc", ClientMsgID: id, Body: "x"}
	}
	carolRecalls4 := in2(5, "carol", "r-5")
	carolRecalls4.Body, carolRecalls4.Kind, carolRecalls4.RefSeq = "", proto.KindRecall, 4
	for _, m := range []NewMessage{in2(1, "alice", "1"), in2(2, "bob", "2"), in2(3, "alice", "3"),
		in2(4, "carol", "4"), carolRecalls4} {
		if _, _, err := st.Append(ctx, m); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range []struct {
		from, to int64
		except   string
		want     string
	}{
		{0, 5, "carol", "alice,bob"},
		{2, 5, "bob", "alice,carol"}, // seq 4 was recalled but is still carol's 'msg'
		{0, 5, "alice", "bob,carol"},
		{4, 5, "alice", ""}, // only the recall row: nobody to tell
	} {
		got, err := st.SendersIn(ctx, 2, c.from, c.to, c.except)
		must(t, err)
		if s := strings.Join(got, ","); s != c.want {
			t.Errorf("SendersIn(%d, %d, except %s) = %q, want %q", c.from, c.to, c.except, s, c.want)
		}
	}
}
