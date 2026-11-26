package clientwire

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	appclient "github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/contract/proto"
)

// fakeCS is a scripted Connection Server: it completes HELLO and hands every later frame to
// the test, which decides when to ACK. Its HELLO_OK names a fake core HTTP base that serves GET
// /difference: by default an empty page at the asked pts; with manual set, each call waits for
// the test's answer. No Postgres or Redis needed.
type fakeCS struct {
	ln        net.Listener
	frames    chan frame
	conns     chan net.Conn
	delivered chan proto.DeliveredMsg
	hellos    chan proto.HelloMsg

	http    *httptest.Server
	manual  bool
	diffs   chan diffReq                 // every GET /difference the client made
	answers chan *proto.DifferenceResult // manual: the answer to the next call (nil = HTTP 503)
}

// diffReq is one GET /difference seen by the fake core.
type diffReq struct {
	pts  int64
	more bool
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
	f := &fakeCS{ln: ln, frames: make(chan frame, 100), conns: make(chan net.Conn, 10), delivered: make(chan proto.DeliveredMsg, 100),
		hellos: make(chan proto.HelloMsg, 10), diffs: make(chan diffReq, 100), answers: make(chan *proto.DifferenceResult, 10)}
	f.http = httptest.NewServer(http.HandlerFunc(f.serveDifference))
	t.Cleanup(func() { ln.Close(); f.http.Close() })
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

// startManualCS is startFakeCS whose /difference calls wait for the test's answers.
func startManualCS(t *testing.T) *fakeCS {
	f := startFakeCS(t)
	f.manual = true
	return f
}

// serveDifference is the fake core's GET /difference.
func (f *fakeCS) serveDifference(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/difference" {
		http.NotFound(w, r) // the client's E2EE key loading also tries this base
		return
	}
	pts, _ := strconv.ParseInt(r.URL.Query().Get("pts"), 10, 64)
	f.diffs <- diffReq{pts: pts, more: r.Header.Get(proto.HeaderDifferenceContinue) == "1"}
	ans := &proto.DifferenceResult{Updates: []proto.Update{}, Pts: pts}
	if f.manual {
		select {
		case ans = <-f.answers:
		case <-time.After(5 * time.Second):
			ans = nil
		}
	}
	if ans == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	json.NewEncoder(w).Encode(ans)
}

// nextDiff waits for the next GET /difference.
func (f *fakeCS) nextDiff(t *testing.T) diffReq {
	t.Helper()
	select {
	case d := <-f.diffs:
		return d
	case <-time.After(3 * time.Second):
		t.Fatal("client made no getDifference")
		return diffReq{}
	}
}

// noDiff asserts no GET /difference within wait.
func (f *fakeCS) noDiff(t *testing.T, wait time.Duration) {
	t.Helper()
	select {
	case d := <-f.diffs:
		t.Fatalf("unexpected getDifference from pts %d", d.pts)
	case <-time.After(wait):
	}
}

// serve answers HELLO, then forwards SEND and DELIVERED frames to the test (PING ignored).
func (f *fakeCS) serve(conn net.Conn) {
	_, body, err := proto.ReadFrame(conn)
	if err != nil {
		return
	}
	var hello proto.HelloMsg
	json.Unmarshal(body, &hello)
	f.hellos <- hello
	proto.WriteFrame(conn, proto.HelloOK, proto.HelloOKMsg{Node: "fake", Media: f.http.URL})
	f.conns <- conn
	for {
		typ, body, err := proto.ReadFrame(conn)
		if err != nil {
			return
		}
		switch typ {
		case proto.Send:
			f.frames <- frame{typ, body}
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
	proto.WriteFrame(conn, proto.Ack, proto.AckMsg{ClientMsgID: m1.ClientMsgID, ConvID: 1, ServerID: 1})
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

// batch writes one MSG_BATCH of message updates in conv 1, pts = server_id = each of pts.
func batch(conn net.Conn, pts ...int64) {
	var us []proto.Update
	for _, p := range pts {
		us = append(us, proto.Update{Pts: p, PtsCount: 1, Kind: proto.UpdateMessage, ConvID: 1, ServerID: p,
			Message: &proto.Message{ConvID: 1, ServerID: p, Sender: "bob", Body: "x"}})
	}
	proto.WriteFrame(conn, proto.MsgBatch, proto.MsgBatchMsg{Updates: us})
}

// TestConnectCallsDifference (v5): every connect starts with getDifference from the device's pts,
// and HELLO carries that pts too.
func TestConnectCallsDifference(t *testing.T) {
	f := startFakeCS(t)
	startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	<-f.conns
	if h := <-f.hellos; h.Pts != 0 || h.V != proto.ProtocolVersion {
		t.Fatalf("HELLO = %+v, want v%d pts 0", h, proto.ProtocolVersion)
	}
	if d := f.nextDiff(t); d.pts != 0 || d.more {
		t.Fatalf("first getDifference = %+v, want pts 0", d)
	}
}

// TestGapCallsOneDifference (replaces the SYNC storm tests): pushes past a gap are held; after
// GapWait the client calls getDifference ONCE from its pts, however many more gapped pushes
// arrive while that call is unanswered. The answer fills the gap and the held updates apply.
func TestGapCallsOneDifference(t *testing.T) {
	old := appclient.GapWait
	appclient.GapWait = 50 * time.Millisecond
	t.Cleanup(func() { appclient.GapWait = old })
	f := startManualCS(t)
	startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns
	f.nextDiff(t)
	f.answers <- &proto.DifferenceResult{Updates: []proto.Update{}, Pts: 0}

	batch(conn, 3)
	if d := f.nextDiff(t); d.pts != 0 {
		t.Fatalf("getDifference from %d, want 0", d.pts)
	}
	batch(conn, 5)
	batch(conn, 6)
	f.noDiff(t, 300*time.Millisecond)
	f.answers <- &proto.DifferenceResult{Pts: 4, Updates: []proto.Update{
		{Pts: 1, PtsCount: 1, Kind: proto.UpdateMessage, ConvID: 1, ServerID: 1, Message: &proto.Message{ConvID: 1, ServerID: 1}},
		{Pts: 2, PtsCount: 1, Kind: proto.UpdateMessage, ConvID: 1, ServerID: 2, Message: &proto.Message{ConvID: 1, ServerID: 2}},
		{Pts: 3, PtsCount: 1, Kind: proto.UpdateMessage, ConvID: 1, ServerID: 3, Message: &proto.Message{ConvID: 1, ServerID: 3}},
		{Pts: 4, PtsCount: 1, Kind: proto.UpdateMessage, ConvID: 1, ServerID: 4, Message: &proto.Message{ConvID: 1, ServerID: 4}},
	}}
	// 5 and 6 now apply on top of 4: nothing is missing, so no further getDifference.
	f.noDiff(t, 300*time.Millisecond)
}

// TestDifferenceFollowsMore: a page answered with more=true is followed at once by the next page
// from the page's pts, marked as a continuation (not rate-limited).
func TestDifferenceFollowsMore(t *testing.T) {
	f := startManualCS(t)
	startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	<-f.conns
	f.nextDiff(t)
	f.answers <- &proto.DifferenceResult{Pts: 1, More: true, Updates: []proto.Update{
		{Pts: 1, PtsCount: 1, Kind: proto.UpdateMessage, ConvID: 1, ServerID: 1, Message: &proto.Message{ConvID: 1, ServerID: 1, Body: "big"}}}}
	if d := f.nextDiff(t); d.pts != 1 || !d.more {
		t.Fatalf("second call = %+v, want pts 1 marked as a continuation", d)
	}
	f.answers <- &proto.DifferenceResult{Updates: []proto.Update{}, Pts: 1}
}

// TestDifferenceErrorRetries (was TestSyncErrorUnsticks): a getDifference that fails does not
// leave the catch-up stuck "in flight": it is asked again after a backoff, and a SYNC_NEEDED later
// starts a new one.
func TestDifferenceErrorRetries(t *testing.T) {
	f := startManualCS(t)
	startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"), func(o *Options) {
		o.RetryBackoff = func(int) time.Duration { return 20 * time.Millisecond }
	})
	conn := <-f.conns
	f.nextDiff(t)
	f.answers <- nil // 503
	if d := f.nextDiff(t); d.pts != 0 {
		t.Fatalf("retry from %d, want 0", d.pts)
	}
	f.answers <- &proto.DifferenceResult{Updates: []proto.Update{}, Pts: 0}
	f.noDiff(t, 200*time.Millisecond)
	proto.WriteFrame(conn, proto.SyncNeeded, proto.SyncNeededMsg{Pts: 30})
	if d := f.nextDiff(t); d.pts != 0 {
		t.Fatalf("after SYNC_NEEDED: getDifference from %d, want 0", d.pts)
	}
	f.answers <- &proto.DifferenceResult{Updates: []proto.Update{}, Pts: 30}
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

// TestNeverGivesUpForGood (finding #3): after appclient.MaxSendRetries fast rounds the client must keep
// retrying slowly instead of freezing the conversation on a healthy socket.
func TestNeverGivesUpForGood(t *testing.T) {
	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"), func(o *Options) {
		o.RetryBackoff = func(int) time.Duration { return 5 * time.Millisecond }
		o.SlowRetry = 30 * time.Millisecond
	})
	conn := <-f.conns
	io.WriteString(stdin, "send 1 stubborn\n")
	for i := range appclient.MaxSendRetries + 2 {
		m := f.nextSend(t)
		if i < appclient.MaxSendRetries+1 {
			proto.WriteFrame(conn, proto.Error, proto.ErrorMsg{Code: proto.CodeRetry, Ref: m.ClientMsgID})
		}
	}
}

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
	proto.WriteFrame(conn, proto.Ack, proto.AckMsg{ClientMsgID: after.ClientMsgID, ConvID: 1, ServerID: 1})
	f.noSend(t)
}

// TestDeliveredDebounced (decision 12): three pushed messages in a burst cost one DELIVERED,
// carrying the cursor at the time it fires.
func TestDeliveredDebounced(t *testing.T) {
	old := appclient.DeliveredEvery
	appclient.DeliveredEvery = 300 * time.Millisecond // wide enough that a loaded -race run still reads the 3 frames inside one window
	t.Cleanup(func() { appclient.DeliveredEvery = old })
	f := startFakeCS(t)
	startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns
	batch(conn, 1)
	batch(conn, 2, 3)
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

// TestBurstCommandWritesWholeWindow: online, `burst` goes through sendBatch and pump, so the CS
// sees the first Window messages in dev_seq order; losing one of them would stall the sliding
// window forever.
func TestBurstCommandWritesWholeWindow(t *testing.T) {
	f := startFakeCS(t)
	w := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"), window(3))
	<-f.conns
	fmt.Fprintln(w, "burst 9 5")
	for i := int64(1); i <= 3; i++ {
		m := f.nextSend(t)
		if m.ConvID != 9 || m.DevSeq != i {
			t.Fatalf("send %d = %+v, want conv 9 dev_seq %d", i, m, i)
		}
	}
	f.noSend(t) // window of 3 holds the other two back
}
