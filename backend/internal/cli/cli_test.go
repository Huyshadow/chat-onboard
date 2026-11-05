package cli

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// fakeCS is a scripted Connection Server: it completes HELLO and hands every later frame to
// the test, which decides when to ACK. No Postgres or Redis needed.
type fakeCS struct {
	ln        net.Listener
	frames    chan frame
	syncs     chan proto.SyncMsg
	conns     chan net.Conn
	delivered chan proto.DeliveredMsg
}

// frame is one client → server frame seen by the fake.
type frame struct {
	typ  proto.Type
	body []byte
}

// startFakeCS listens on loopback and serves connections until the test ends.
func startFakeCS(t *testing.T) *fakeCS {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeCS{ln: ln, frames: make(chan frame, 100), syncs: make(chan proto.SyncMsg, 100), conns: make(chan net.Conn, 10), delivered: make(chan proto.DeliveredMsg, 100)}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go f.serve(conn)
		}
	}()
	return f
}

// serve answers HELLO, then forwards SEND and SYNC frames to the test (INBOX/PING ignored).
func (f *fakeCS) serve(conn net.Conn) {
	if _, _, err := proto.ReadFrame(conn); err != nil {
		return
	}
	proto.WriteFrame(conn, proto.HelloOK, proto.HelloOKMsg{Node: "fake"})
	f.conns <- conn
	for {
		typ, body, err := proto.ReadFrame(conn)
		if err != nil {
			return
		}
		switch typ {
		case proto.Send:
			f.frames <- frame{typ, body}
		case proto.Sync:
			var m proto.SyncMsg
			json.Unmarshal(body, &m)
			f.syncs <- m
		case proto.Delivered:
			var m proto.DeliveredMsg
			json.Unmarshal(body, &m)
			f.delivered <- m
		}
	}
}

// nextSend waits for the next SEND the client writes.
func (f *fakeCS) nextSend(t *testing.T) proto.SendMsg {
	t.Helper()
	select {
	case fr := <-f.frames:
		var m proto.SendMsg
		json.Unmarshal(fr.body, &m)
		return m
	case <-time.After(3 * time.Second):
		t.Fatal("client sent nothing")
		return proto.SendMsg{}
	}
}

// noSend asserts the client writes no SEND for a short while.
func (f *fakeCS) noSend(t *testing.T) {
	t.Helper()
	select {
	case fr := <-f.frames:
		t.Fatalf("unexpected SEND %s", fr.body)
	case <-time.After(300 * time.Millisecond):
	}
}

// startClient runs zcli against addr with a pipe for stdin, until the test ends. opts may
// tweak the options (window, lag) before start.
func startClient(t *testing.T, addr, statePath string, opts ...func(*Options)) *io.PipeWriter {
	t.Helper()
	in, w := io.Pipe()
	o := Options{User: "alice", Device: "phone", Addrs: []string{addr},
		StatePath: statePath, In: in, Out: io.Discard}
	for _, f := range opts {
		f(&o)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		Run(ctx, o)
	}()
	t.Cleanup(func() { cancel(); w.Close(); <-done })
	return w
}

// window sets the client's in-flight window.
func window(n int) func(*Options) { return func(o *Options) { o.Window = n } }

// TestWindowLimitsInFlight: with a window of 2, the third message of a conversation waits
// until the first is ACKed. Another conversation has its own window.
func TestWindowLimitsInFlight(t *testing.T) {
	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"), window(2))
	conn := <-f.conns

	io.WriteString(stdin, "send 1 m1\nsend 1 m2\nsend 1 m3\nsend 2 other\n")
	m1, m2, other := f.nextSend(t), f.nextSend(t), f.nextSend(t)
	if m1.Body != "m1" || m2.Body != "m2" || other.Body != "other" {
		t.Fatalf("first sends = %q %q %q, want m1 m2 (window 2) then other", m1.Body, m2.Body, other.Body)
	}
	f.noSend(t)
	proto.WriteFrame(conn, proto.Ack, proto.AckMsg{ClientMsgID: m1.ClientMsgID, ConvID: 1, Seq: 1})
	if m3 := f.nextSend(t); m3.Body != "m3" {
		t.Fatalf("after ACK of m1 got %q, want m3", m3.Body)
	}
}

// TestDevSeqNumbersPerConv: every queued message carries the next dev_seq of its conversation.
func TestDevSeqNumbersPerConv(t *testing.T) {
	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	<-f.conns
	io.WriteString(stdin, "send 1 a\nsend 2 x\nsend 1 b\n")
	// Identify the sends by body: if the commands land before the socket is installed, the
	// reconnect pump sends each conversation's queue in turn, so the order ACROSS conversations
	// is not fixed (only within one, which is what dev_seq is about).
	got := map[string]proto.SendMsg{}
	for range 3 {
		m := f.nextSend(t)
		got[m.Body] = m
	}
	a, x, b := got["a"], got["x"], got["b"]
	if a.DevSeq != 1 || x.DevSeq != 1 || b.DevSeq != 2 {
		t.Fatalf("dev_seqs a=%d x=%d b=%d, want 1 1 2", a.DevSeq, x.DevSeq, b.DevSeq)
	}
}

// TestGoBackN (Review Focus #4): A and B are both in flight. A gets "retry" (failover) and B,
// arriving after it, gets "out_of_order". After the backoff the client resends from the
// oldest unACKed message: A then B, same ids and dev_seqs.
func TestGoBackN(t *testing.T) {
	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns

	io.WriteString(stdin, "send 1 A\nsend 1 B\n")
	a, b := f.nextSend(t), f.nextSend(t)
	proto.WriteFrame(conn, proto.Error, proto.ErrorMsg{Code: proto.CodeRetry, Ref: a.ClientMsgID})
	proto.WriteFrame(conn, proto.Error, proto.ErrorMsg{Code: proto.CodeOutOfOrder, Ref: b.ClientMsgID, Expect: 1})
	a2, b2 := f.nextSend(t), f.nextSend(t)
	if a2.ClientMsgID != a.ClientMsgID || b2.ClientMsgID != b.ClientMsgID || a2.DevSeq != 1 || b2.DevSeq != 2 {
		t.Fatalf("resent %+v then %+v, want A(1) then B(2)", a2, b2)
	}
	f.noSend(t)
}

// TestRenumberAfterStateLoss (Review Focus #3): this device lost its state file, so it numbers
// from 1 while the server expects 51. The head is refused with expect=51; the client must
// renumber its queue from 51 and resend.
func TestRenumberAfterStateLoss(t *testing.T) {
	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns

	io.WriteString(stdin, "send 1 A\nsend 1 B\n")
	a, b := f.nextSend(t), f.nextSend(t)
	proto.WriteFrame(conn, proto.Error, proto.ErrorMsg{Code: proto.CodeOutOfOrder, Ref: a.ClientMsgID, Expect: 51})
	proto.WriteFrame(conn, proto.Error, proto.ErrorMsg{Code: proto.CodeOutOfOrder, Ref: b.ClientMsgID, Expect: 51})
	a2, b2 := f.nextSend(t), f.nextSend(t)
	if a2.DevSeq != 51 || b2.DevSeq != 52 || a2.ClientMsgID != a.ClientMsgID {
		t.Fatalf("after renumber got A=%d B=%d, want 51 52", a2.DevSeq, b2.DevSeq)
	}
}

// TestRejectedHeadIsDropped: a message the server will never accept (forbidden) is dropped.
// The message behind it was numbered after it, so the server says "out_of_order, expect 1";
// the client renumbers it into the hole and the queue moves on.
func TestRejectedHeadIsDropped(t *testing.T) {
	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns

	io.WriteString(stdin, "send 3 not mine\nsend 3 next\n")
	bad, next := f.nextSend(t), f.nextSend(t)
	proto.WriteFrame(conn, proto.Error, proto.ErrorMsg{Code: proto.CodeForbidden, Ref: bad.ClientMsgID})
	proto.WriteFrame(conn, proto.Error, proto.ErrorMsg{Code: proto.CodeOutOfOrder, Ref: next.ClientMsgID, Expect: 1})
	if again := f.nextSend(t); again.Body != "next" || again.DevSeq != 1 {
		t.Fatalf("got %+v, want 'next' renumbered to dev_seq 1", again)
	}
}

// TestLagKeepsOrder: --lag delays every outgoing frame but must never reorder them.
func TestLagKeepsOrder(t *testing.T) {
	f := startFakeCS(t)
	start := time.Now()
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"),
		func(o *Options) { o.Lag = 80 * time.Millisecond })
	<-f.conns
	io.WriteString(stdin, "send 1 one\nsend 1 two\nsend 1 three\n")
	for _, want := range []string{"one", "two", "three"} {
		if got := f.nextSend(t).Body; got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
	}
	if time.Since(start) < 80*time.Millisecond {
		t.Fatal("frames arrived without the configured lag")
	}
}

// TestPendingSurvivesRestart: quit while a message is unacknowledged, start a new client on
// the same state file, and it sends that message again with the same id and dev_seq.
func TestPendingSurvivesRestart(t *testing.T) {
	f := startFakeCS(t)
	path := filepath.Join(t.TempDir(), "s.json")
	ctx, cancel := context.WithCancel(context.Background())
	in, w := io.Pipe()
	done := make(chan struct{})
	go func() {
		Run(ctx, Options{User: "alice", Device: "phone", Addrs: []string{f.ln.Addr().String()},
			StatePath: path, In: in, Out: io.Discard})
		close(done)
	}()
	<-f.conns
	io.WriteString(w, "send 1 survive me\n")
	first := f.nextSend(t)
	cancel()
	w.Close()
	<-done

	startClient(t, f.ln.Addr().String(), path)
	<-f.conns
	if again := f.nextSend(t); again.ClientMsgID != first.ClientMsgID || again.DevSeq != first.DevSeq || again.Body != "survive me" {
		t.Fatalf("after restart got %+v, want the same pending message", again)
	}
}

// TestSyncSkipsLogHole: the Log has no seq 1 (data loss, or a bug elsewhere). The client gets
// DELIVER #3, SYNCs from 0, and the answer starts at #2. The Log is the truth, so #1 does not
// exist: the client must move past the hole, not SYNC forever (a real bug we hit: 7,451
// SYNCs in 9 seconds).
func TestSyncSkipsLogHole(t *testing.T) {
	f := startFakeCS(t)
	startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns

	proto.WriteFrame(conn, proto.Deliver, proto.Message{ConvID: 1, Seq: 3, Body: "c"})
	req := nextSync(t, f)
	if req.FromSeq != 0 {
		t.Fatalf("SYNC from %d, want 0", req.FromSeq)
	}
	proto.WriteFrame(conn, proto.SyncResult, proto.SyncResultMsg{ConvID: 1, FromSeq: 0,
		Messages: []proto.Message{{ConvID: 1, Seq: 2, Body: "b"}, {ConvID: 1, Seq: 3, Body: "c"}}})
	proto.WriteFrame(conn, proto.Deliver, proto.Message{ConvID: 1, Seq: 4, Body: "d"})
	select {
	case m := <-f.syncs:
		t.Fatalf("client SYNCed again (from %d) after the Log answered", m.FromSeq)
	case <-time.After(300 * time.Millisecond):
	}
}

// TestOneSyncInFlight: three DELIVERs with gaps arrive before the first SYNC is answered.
// Only one SYNC per conversation may be outstanding, or gaps multiply into a storm.
func TestOneSyncInFlight(t *testing.T) {
	f := startFakeCS(t)
	startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns
	for _, seq := range []int64{5, 6, 7} {
		proto.WriteFrame(conn, proto.Deliver, proto.Message{ConvID: 1, Seq: seq})
	}
	nextSync(t, f)
	select {
	case m := <-f.syncs:
		t.Fatalf("second SYNC (from %d) while the first is unanswered", m.FromSeq)
	case <-time.After(300 * time.Millisecond):
	}
}

// nextSync waits for the next SYNC the client sends.
func nextSync(t *testing.T, f *fakeCS) proto.SyncMsg {
	t.Helper()
	select {
	case m := <-f.syncs:
		return m
	case <-time.After(3 * time.Second):
		t.Fatal("client sent no SYNC")
		return proto.SyncMsg{}
	}
}

// TestIncarnationOnEverySend (finding #1): every SEND carries this state file's incarnation,
// and a lost state file means a different one.
func TestIncarnationOnEverySend(t *testing.T) {
	f := startFakeCS(t)
	dir := t.TempDir()
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(dir, "a.json"))
	<-f.conns
	io.WriteString(stdin, "send 1 a\n")
	a := f.nextSend(t)
	stdin2 := startClient(t, f.ln.Addr().String(), filepath.Join(dir, "b.json"))
	<-f.conns
	io.WriteString(stdin2, "send 1 b\n")
	b := f.nextSend(t)
	if a.Inc == "" || b.Inc == "" || a.Inc == b.Inc || b.DevSeq != 1 {
		t.Fatalf("inc a=%q b=%q devseq b=%d, want two different non-empty incarnations, b starting at 1", a.Inc, b.Inc, b.DevSeq)
	}
}

// TestLegacyStateIsNumbered (finding #2): a state file written by the M1 client has outbox
// entries with dev_seq 0 and no incarnation. Loading it must give them an incarnation and
// number them 1, 2, … in order, so they can't be overtaken by newer numbered messages.
func TestLegacyStateIsNumbered(t *testing.T) {
	path := filepath.Join(t.TempDir(), "old.json")
	os.WriteFile(path, []byte(`{"cursors":{},"outbox":[
		{"conv_id":1,"client_msg_id":"x","body":"first"},
		{"conv_id":1,"client_msg_id":"y","body":"second"}]}`), 0o644)
	st, err := LoadState(path)
	if err != nil {
		t.Fatal(err)
	}
	p := st.Pending(1)
	if st.Inc == "" || p[0].DevSeq != 1 || p[1].DevSeq != 2 || p[0].Inc != st.Inc {
		t.Fatalf("inc=%q pending=%+v, want numbered 1,2 under the new incarnation", st.Inc, p)
	}
	if m := st.Enqueue(proto.SendMsg{ConvID: 1, ClientMsgID: "z"}); m.DevSeq != 3 {
		t.Fatalf("next dev_seq = %d, want 3", m.DevSeq)
	}
}

// TestNeverGivesUpForGood (finding #3): after MaxSendRetries fast rounds the client must keep
// retrying slowly instead of freezing the conversation on a healthy socket.
func TestNeverGivesUpForGood(t *testing.T) {
	oldBackoff, oldSlow := retryBackoff, slowRetry
	retryBackoff = func(int) time.Duration { return 5 * time.Millisecond }
	slowRetry = 30 * time.Millisecond
	t.Cleanup(func() { retryBackoff, slowRetry = oldBackoff, oldSlow })

	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns
	io.WriteString(stdin, "send 1 stubborn\n")
	for i := range MaxSendRetries + 2 {
		m := f.nextSend(t)
		if i < MaxSendRetries+1 {
			proto.WriteFrame(conn, proto.Error, proto.ErrorMsg{Code: proto.CodeRetry, Ref: m.ClientMsgID})
		}
	}
}
