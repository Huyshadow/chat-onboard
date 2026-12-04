package clientwire

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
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
	keys    http.HandlerFunc             // when set, answers the E2EE key directory calls (/keys/...) instead of a 404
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
		if f.keys != nil && strings.HasPrefix(r.URL.Path, "/keys/") {
			f.keys(w, r)
			return
		}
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

// serve answers HELLO, then forwards SEND_BATCH and DELIVERED frames to the test (PING ignored).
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
		case proto.SendBatch:
			f.frames <- frame{typ, body}
		case proto.Delivered:
			var m proto.DeliveredMsg
			json.Unmarshal(body, &m)
			f.delivered <- m
		}
	}
}

// nextSend waits for the next SEND_BATCH the client writes.
func (f *fakeCS) nextSend(t *testing.T) proto.SendBatchMsg {
	t.Helper()
	select {
	case fr := <-f.frames:
		var m proto.SendBatchMsg
		json.Unmarshal(fr.body, &m)
		return m
	case <-time.After(3 * time.Second):
		t.Fatal("client sent nothing")
		return proto.SendBatchMsg{}
	}
}

// noSend asserts the client writes no SEND_BATCH for a short while.
func (f *fakeCS) noSend(t *testing.T) {
	t.Helper()
	select {
	case fr := <-f.frames:
		t.Fatalf("unexpected SEND_BATCH %s", fr.body)
	case <-time.After(300 * time.Millisecond):
	}
}

// ackAll answers batch b with ok for every message, at server_ids from seq.
func ackAll(conn net.Conn, b proto.SendBatchMsg, seq int64) {
	a := proto.AckBatchMsg{ConvID: b.ConvID}
	for i, it := range b.Items {
		a.Items = append(a.Items, proto.AckItem{ClientMsgID: it.ClientMsgID, Status: proto.AckOK, ServerID: seq + int64(i)})
	}
	proto.WriteFrame(conn, proto.AckBatch, a)
}

// bodiesOf lists a batch's bodies.
func bodiesOf(b proto.SendBatchMsg) []string {
	var out []string
	for _, it := range b.Items {
		out = append(out, it.Body)
	}
	return out
}

// drain reads and ACKs batches until n messages went out, and returns their bodies in order.
func (f *fakeCS) drain(t *testing.T, conn net.Conn, n int) []string {
	t.Helper()
	var out []string
	for len(out) < n {
		b := f.nextSend(t)
		out = append(out, bodiesOf(b)...)
		ackAll(conn, b, int64(len(out)))
	}
	return out
}

// startClient runs zcli against addr with a pipe for stdin, until the test ends. opts may
// tweak the options (batch size, lag) before start.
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

// batchOf caps the client's batches at n messages.
func batchOf(n int) func(*Options) { return func(o *Options) { o.Batch = n } }

// TestOneBatchInFlightPerConv (v6): one SEND_BATCH per conversation is in flight; the next one
// waits for its ACK_BATCH. Another conversation has its own. (The commands may land before or after
// the socket is up, so the first batch of conv 1 holds m1 and maybe m2.)
func TestOneBatchInFlightPerConv(t *testing.T) {
	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"), batchOf(2))
	conn := <-f.conns

	io.WriteString(stdin, "send 1 m1\nsend 1 m2\nsend 1 m3\nsend 2 other\n")
	byConv := map[int64]proto.SendBatchMsg{}
	for range 2 {
		b := f.nextSend(t)
		byConv[b.ConvID] = b
	}
	first, other := byConv[1], byConv[2]
	if len(first.Items) == 0 || first.Items[0].Body != "m1" || len(first.Items) > 2 || fmt.Sprint(bodiesOf(other)) != "[other]" {
		t.Fatalf("first batches = %v / %v, want m1 (+m2) for conv 1 and other for conv 2", bodiesOf(first), bodiesOf(other))
	}
	f.noSend(t)
	ackAll(conn, first, 1)
	next := f.nextSend(t)
	if got := fmt.Sprint(append(bodiesOf(first), bodiesOf(next)...)); next.ConvID != 1 || got != "[m1 m2 m3]" {
		t.Fatalf("after the ACK_BATCH conv %d got %s, want the rest of m1 m2 m3 in order", next.ConvID, got)
	}
}

// TestRetryResendsSameBatch (Review Focus 6): a batch answered "retry" committed nothing. After the
// backoff the client sends it again from its oldest message: same ids, same order.
func TestRetryResendsSameBatch(t *testing.T) {
	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"), func(o *Options) {
		o.RetryBackoff = func(int) time.Duration { return 20 * time.Millisecond }
	})
	conn := <-f.conns

	io.WriteString(stdin, "send 1 A\nsend 1 B\n")
	b := f.nextSend(t)
	proto.WriteFrame(conn, proto.AckBatch, proto.AckBatchMsg{ConvID: 1, Status: proto.BatchRetry})
	again := f.nextSend(t)
	if again.Items[0].ClientMsgID != b.Items[0].ClientMsgID || again.Items[0].Body != "A" {
		t.Fatalf("resent %+v, want A first with its id", again)
	}
	if got := bodiesOf(again); fmt.Sprint(got) != "[A B]" {
		t.Fatalf("resent %v, want [A B]", got)
	}
	ackAll(conn, again, 1)
	f.noSend(t)
}

// TestRejectedHeadIsDropped: a message the server will never accept (forbidden) is dropped; the
// one behind it is sent, and the refused one never goes again.
func TestRejectedHeadIsDropped(t *testing.T) {
	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns

	io.WriteString(stdin, "send 3 not mine\nsend 3 next\n")
	b := f.nextSend(t)
	a := proto.AckBatchMsg{ConvID: 3, Items: []proto.AckItem{{ClientMsgID: b.Items[0].ClientMsgID, Status: proto.AckRejected, Code: proto.CodeForbidden}}}
	for _, it := range b.Items[1:] {
		a.Items = append(a.Items, proto.AckItem{ClientMsgID: it.ClientMsgID, Status: proto.AckOK, ServerID: 1})
	}
	proto.WriteFrame(conn, proto.AckBatch, a)
	if len(b.Items) == 1 {
		next := f.nextSend(t)
		if fmt.Sprint(bodiesOf(next)) != "[next]" {
			t.Fatalf("got %v, want [next]", bodiesOf(next))
		}
		ackAll(conn, next, 1)
	}
	f.noSend(t)
}

// TestLagKeepsOrder: --lag delays every outgoing frame but must never reorder them.
func TestLagKeepsOrder(t *testing.T) {
	f := startFakeCS(t)
	start := time.Now()
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"),
		func(o *Options) { o.Lag = 80 * time.Millisecond })
	conn := <-f.conns
	io.WriteString(stdin, "send 1 one\nsend 1 two\nsend 1 three\n")
	if got := fmt.Sprint(f.drain(t, conn, 3)); got != "[one two three]" {
		t.Fatalf("got %s, want [one two three]", got)
	}
	if time.Since(start) < 80*time.Millisecond {
		t.Fatal("frames arrived without the configured lag")
	}
}

// TestPendingSurvivesRestart: quit while a message is unacknowledged, start a new client on
// the same state file, and it sends that message again with the same id.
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
	first := f.nextSend(t).Items[0]
	cancel()
	w.Close()
	<-done

	startClient(t, f.ln.Addr().String(), path)
	<-f.conns
	if again := f.nextSend(t).Items[0]; again.ClientMsgID != first.ClientMsgID || again.Body != "survive me" {
		t.Fatalf("after restart got %+v, want the same pending message", again)
	}
}

// TestRunWaitsForKeyLoading: when Run returns, the E2EE key loading that HELLO_OK started is over
// too. It used to run on its own goroutine with a background context: it outlived Run, kept
// creating <user>-<device>.keys.json(.lock) in the state directory (so t.TempDir's RemoveAll
// failed with "directory not empty", about 1 run in 30 of TestPendingSurvivesRestart) and held
// the key file lock for as long as the process lived. Here the key directory never answers, so
// the load is certain to be in flight when the client quits.
func TestRunWaitsForKeyLoading(t *testing.T) {
	f := startFakeCS(t)
	reached := make(chan struct{}, 1)
	release := make(chan struct{})
	f.keys = func(w http.ResponseWriter, r *http.Request) {
		select {
		case reached <- struct{}{}:
		default:
		}
		select { // a client that gives up cancels the request; otherwise the test frees it
		case <-r.Context().Done():
		case <-release:
		}
		http.Error(w, "no keys", http.StatusServiceUnavailable)
	}
	t.Cleanup(func() { close(release) }) // runs before f.http.Close, which waits for handlers

	dir := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	in, w := io.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		Run(ctx, Options{User: "alice", Device: "phone", Addrs: []string{f.ln.Addr().String()},
			StatePath: filepath.Join(dir, "s.json"), In: in, Out: io.Discard})
	}()
	select {
	case <-reached:
	case <-time.After(5 * time.Second):
		t.Fatal("the client never asked the key directory")
	}
	cancel()
	w.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after quit: key loading ignores the context")
	}

	// Nothing may still be working in the state directory: the key file lock is free again.
	lock, err := os.OpenFile(filepath.Join(dir, "alice-phone.keys.json.lock"), os.O_RDWR, 0)
	if err != nil {
		t.Fatalf("key lock file: %v", err)
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatalf("Run returned while key loading still holds the key file lock: %v", err)
	}
}

// TestRunLeavesNoCatchUpWritingAfterQuit: a getDifference that is still waiting for the core when
// the client quits must be abandoned, not applied later. It used to run on a detached goroutine
// with a background context: its answer reached the engine after Run returned and SaveLazy
// created s.json in a directory the caller already considered finished (the second cause of
// TestPendingSurvivesRestart's "directory not empty", about 1 run in 300).
func TestRunLeavesNoCatchUpWritingAfterQuit(t *testing.T) {
	f := startManualCS(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "s.json")
	ctx, cancel := context.WithCancel(context.Background())
	in, w := io.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		Run(ctx, Options{User: "alice", Device: "phone", Addrs: []string{f.ln.Addr().String()},
			StatePath: path, In: in, Out: io.Discard})
	}()
	f.nextDiff(t) // the catch-up is on the wire and unanswered
	cancel()
	w.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after quit: the pending getDifference holds it")
	}
	// The core answers only now, after Run returned. The answer must change nothing.
	f.answers <- &proto.DifferenceResult{Updates: []proto.Update{}, Pts: 5}
	time.Sleep(300 * time.Millisecond)
	if _, err := os.Stat(path); err == nil {
		t.Fatal("the state file was written after Run returned: a late getDifference answer was applied")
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
		if m.Items[0].Body != "stubborn" {
			t.Fatalf("round %d sent %v", i, bodiesOf(m))
		}
		if i < appclient.MaxSendRetries+1 {
			proto.WriteFrame(conn, proto.AckBatch, proto.AckBatchMsg{ConvID: 1, Status: proto.BatchRetry})
		}
	}
}

// TestRecallCommand: `recall 1 7` queues a message with kind recall, ref 7, no body, alone in its
// SEND_BATCH (Ruling R2).
func TestRecallCommand(t *testing.T) {
	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	<-f.conns
	io.WriteString(stdin, "recall 1 7\n")
	b := f.nextSend(t)
	if m := b.Items[0]; len(b.Items) != 1 || b.ConvID != 1 || m.Kind != proto.KindRecall || m.RefSeq != 7 || m.Body != "" {
		t.Fatalf("recall SEND_BATCH = %+v", b)
	}
}

// TestNotAllowedIsDropped (decision 5): not_allowed is final. The recall leaves the outbox and
// is never resent; the message queued behind it goes in the next batch.
func TestNotAllowedIsDropped(t *testing.T) {
	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns
	io.WriteString(stdin, "recall 1 7\nsend 1 after\n")
	rc := f.nextSend(t)
	if len(rc.Items) != 1 || rc.Items[0].Kind != proto.KindRecall {
		t.Fatalf("first batch = %+v, want the recall alone", rc)
	}
	proto.WriteFrame(conn, proto.AckBatch, proto.AckBatchMsg{ConvID: 1, Items: []proto.AckItem{
		{ClientMsgID: rc.Items[0].ClientMsgID, Status: proto.AckRejected, Code: proto.CodeNotAllowed}}})
	after := f.nextSend(t)
	if fmt.Sprint(bodiesOf(after)) != "[after]" {
		t.Fatalf("then %v, want [after]", bodiesOf(after))
	}
	ackAll(conn, after, 1)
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
		if len(d.Items) != 1 || d.Items[0] != (proto.DeliveredItem{ConvID: 1, UpTo: 3}) {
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

// TestBurstCommandSendsBatches: online, `burst` saves every message once and then sends them in
// batches (of 3 here), one in flight: 5 messages go as 3 + 2 in order, the second only after the
// first's ACK_BATCH.
func TestBurstCommandSendsBatches(t *testing.T) {
	f := startFakeCS(t)
	w := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"), batchOf(3))
	conn := <-f.conns
	fmt.Fprintln(w, "burst 9 5")
	b := f.nextSend(t)
	if b.ConvID != 9 || fmt.Sprint(bodiesOf(b)) != "[burst 1/5 burst 2/5 burst 3/5]" {
		t.Fatalf("first batch = conv %d %v", b.ConvID, bodiesOf(b))
	}
	f.noSend(t) // one batch in flight holds the other two back
	ackAll(conn, b, 1)
	if b2 := f.nextSend(t); fmt.Sprint(bodiesOf(b2)) != "[burst 4/5 burst 5/5]" {
		t.Fatalf("second batch = %v", bodiesOf(b2))
	}
}
