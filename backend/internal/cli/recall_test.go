package cli

import (
	"io"
	"path/filepath"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// TestRecallCommand: `recall 1 7` queues a SEND with kind recall, ref 7, no body, numbered like
// any message of conv 1.
func TestRecallCommand(t *testing.T) {
	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	<-f.conns
	io.WriteString(stdin, "recall 1 7\n")
	m := f.nextSend(t)
	if m.Kind != proto.KindRecall || m.RefSeq != 7 || m.Body != "" || m.DevSeq != 1 {
		t.Fatalf("recall SEND = %+v", m)
	}
}

// TestNotAllowedIsDropped (decision 5): not_allowed is final. The recall leaves the outbox and
// is never resent. Against a real server the refused recall still consumed a dev_seq, so the
// message queued behind it recovers through one out_of_order renumber round.
func TestNotAllowedIsDropped(t *testing.T) {
	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns
	io.WriteString(stdin, "recall 1 7\nsend 1 after\n")
	rc, after := f.nextSend(t), f.nextSend(t)
	proto.WriteFrame(conn, proto.Error, proto.ErrorMsg{Code: proto.CodeNotAllowed, Ref: rc.ClientMsgID})
	proto.WriteFrame(conn, proto.Ack, proto.AckMsg{ClientMsgID: after.ClientMsgID, ConvID: 1, Seq: 1})
	f.noSend(t)
}

// TestDeliveredDebounced (decision 12): three DELIVERs in a burst cost one DELIVERED, carrying
// the cursor at the time it fires.
func TestDeliveredDebounced(t *testing.T) {
	old := DeliveredEvery
	DeliveredEvery = 300 * time.Millisecond // wide enough that a loaded -race run still reads the 3 frames inside one window
	t.Cleanup(func() { DeliveredEvery = old })
	f := startFakeCS(t)
	startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns
	for seq := int64(1); seq <= 3; seq++ {
		proto.WriteFrame(conn, proto.Deliver, proto.Message{ConvID: 1, Seq: seq, Sender: "bob", Body: "x"})
	}
	select {
	case d := <-f.delivered:
		if d != (proto.DeliveredMsg{ConvID: 1, UpToSeq: 3}) {
			t.Fatalf("DELIVERED = %+v, want conv 1 up to 3", d)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no DELIVERED")
	}
	select {
	case d := <-f.delivered:
		t.Fatalf("second DELIVERED %+v: the burst should cost one", d)
	case <-time.After(200 * time.Millisecond):
	}
}

// TestRender: a recall names what it withdrew; a recalled original never shows old text.
func TestRender(t *testing.T) {
	base := proto.Message{ConvID: 1, Seq: 3, Sender: "alice", SenderDevice: "phone"}
	ev, orig, plain := base, base, base
	ev.Kind, ev.RefSeq = proto.KindRecall, 1
	orig.Recalled = true
	plain.Body = "hi"
	for m, want := range map[*proto.Message]string{
		&ev:    "[conv 1 #3] alice@phone: ↩ recalled #1",
		&orig:  "[conv 1 #3] alice@phone: (message recalled)",
		&plain: "[conv 1 #3] alice@phone: hi",
	} {
		if got := render(*m); got != want {
			t.Errorf("render = %q, want %q", got, want)
		}
	}
}
