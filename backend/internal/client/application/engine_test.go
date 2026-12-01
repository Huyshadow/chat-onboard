package application

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
)

// fakeCmds records what the Engine asks the network to do.
type fakeCmds struct {
	mu      sync.Mutex
	sent    []PendingMessage
	batches [][]PendingMessage
	diffs   []int64 // getDifference pts asked
	hist    []int64 // conversations whose history was asked
	reads   []int64
	nDeliv  int
}

func (f *fakeCmds) SendBatch(_ int64, ms []PendingMessage) error {
	f.mu.Lock()
	f.sent = append(f.sent, ms...)
	f.batches = append(f.batches, append([]PendingMessage(nil), ms...))
	f.mu.Unlock()
	return nil
}
func (f *fakeCmds) sentBatches() [][]PendingMessage {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([][]PendingMessage(nil), f.batches...)
}
func (f *fakeCmds) Difference(pts int64, more bool) error {
	f.mu.Lock()
	f.diffs = append(f.diffs, pts)
	f.mu.Unlock()
	return nil
}
func (f *fakeCmds) History(conv int64) error {
	f.mu.Lock()
	f.hist = append(f.hist, conv)
	f.mu.Unlock()
	return nil
}
func (f *fakeCmds) calls() (diffs, hist []int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]int64(nil), f.diffs...), append([]int64(nil), f.hist...)
}
func (f *fakeCmds) Delivered(conv, upTo int64) error {
	f.mu.Lock()
	f.nDeliv++
	f.mu.Unlock()
	return nil
}
func (f *fakeCmds) Read(conv, upTo int64) error {
	f.mu.Lock()
	f.reads = append(f.reads, upTo)
	f.mu.Unlock()
	return nil
}

func (f *fakeCmds) sends() []PendingMessage {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]PendingMessage(nil), f.sent...)
}

// bufOut captures the Engine's output as lines.
type bufOut struct {
	mu sync.Mutex
	sb strings.Builder
}

func (b *bufOut) Printf(format string, args ...any) {
	b.mu.Lock()
	fmt.Fprintf(&b.sb, format+"\n", args...)
	b.mu.Unlock()
}
func (b *bufOut) Message(m chat.Message, text string) {
	b.Printf("[conv %d #%d] %s", m.ConvID, m.ServerID, text)
}
func (b *bufOut) Receipt(rc chat.ReceiptState) {
	b.Printf("✓✓ conv %d: %s has #%d, read #%d", rc.ConvID, rc.User, rc.DeliveredSeq, rc.ReadSeq)
}
func (b *bufOut) String() string { b.mu.Lock(); defer b.mu.Unlock(); return b.sb.String() }

func newEngine(t *testing.T, store StateStore, opt EngineOptions) (*Engine, *fakeCmds, *bufOut) {
	t.Helper()
	st, err := LoadState(store)
	if err != nil {
		t.Fatal(err)
	}
	cmds, out := &fakeCmds{}, &bufOut{}
	opt.User, opt.Device = "alice", "phone"
	e := NewEngine(st, cmds, out, nil, opt)
	t.Cleanup(e.Stop)
	return e, cmds, out
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// okAck answers a batch with ok for every message, at server_ids from seq.
func okAck(conv int64, batch []PendingMessage, seq int64) AckBatch {
	a := AckBatch{ConvID: conv}
	for i, m := range batch {
		a.Items = append(a.Items, AckItem{ClientMsgID: m.ClientMsgID, Status: AckOK, ServerID: seq + int64(i)})
	}
	return a
}

func bodies(ms []PendingMessage) []string {
	out := make([]string, len(ms))
	for i, m := range ms {
		out[i] = m.Body
	}
	return out
}

// TestEngineOneBatchInFlight (v6, spec §6.1): one SEND_BATCH per conversation is in flight. The
// first message goes alone at once; the 15 typed while it is in flight wait, and its ACK_BATCH
// lets the next batch go: 12 (the cap), then the last 3. Order is typing order.
func TestEngineOneBatchInFlight(t *testing.T) {
	e, cmds, _ := newEngine(t, &memStore{}, EngineOptions{})
	e.Handle(Connected{})
	for i := range 16 {
		e.SendText(1, fmt.Sprint("m", i))
	}
	b := cmds.sentBatches()
	if len(b) != 1 || len(b[0]) != 1 || b[0][0].Body != "m0" {
		t.Fatalf("batches before any ACK = %v, want [m0] alone", b)
	}
	e.Handle(okAck(1, b[0], 1))
	b = cmds.sentBatches()
	if len(b) != 2 || len(b[1]) != MaxBatch || b[1][0].Body != "m1" || b[1][11].Body != "m12" {
		t.Fatalf("second batch = %v, want m1..m12", bodies(b[len(b)-1]))
	}
	e.Handle(okAck(1, b[1], 2))
	b = cmds.sentBatches()
	if len(b) != 3 || fmt.Sprint(bodies(b[2])) != "[m13 m14 m15]" {
		t.Fatalf("third batch = %v, want m13..m15", bodies(b[len(b)-1]))
	}
	e.Handle(okAck(1, b[2], 14))
	if len(e.st.Pending(1)) != 0 || len(cmds.sentBatches()) != 3 {
		t.Fatal("outbox not empty or an extra batch after the last ACK")
	}
}

// TestEngineRetryResendsSameBatch: "retry" committed nothing; after the backoff the SAME batch goes
// again: same ids, same order, nothing added in between.
func TestEngineRetryResendsSameBatch(t *testing.T) {
	e, cmds, _ := newEngine(t, &memStore{}, EngineOptions{RetryBackoff: func(int) time.Duration { return time.Millisecond }})
	e.Handle(Connected{})
	e.SendText(1, "A")
	first := cmds.sentBatches()[0]
	e.SendText(1, "B") // waits behind A's batch
	e.Handle(AckBatch{ConvID: 1, Status: BatchRetry})
	waitFor(t, "the resend", func() bool { return len(cmds.sentBatches()) >= 2 })
	again := cmds.sentBatches()[1]
	if len(again) != 2 || again[0].ClientMsgID != first[0].ClientMsgID || again[1].Body != "B" {
		t.Fatalf("resent %v, want A (same id) then B", bodies(again))
	}
}

// TestEngineRateLimitedPausesOnlyThatConv (Review Focus 3): rate_limited on conv 1 holds conv 1 for
// retry_after and then resends the same batch; conv 2 keeps sending meanwhile; nothing is dropped.
func TestEngineRateLimitedPausesOnlyThatConv(t *testing.T) {
	e, cmds, out := newEngine(t, &memStore{}, EngineOptions{})
	e.Handle(Connected{})
	e.SendText(1, "one")
	first := cmds.sentBatches()[0]
	e.Handle(AckBatch{ConvID: 1, Status: BatchRateLimit, RetryAfterMs: 80})
	e.SendText(2, "other chat")
	if b := cmds.sentBatches(); len(b) != 2 || b[1][0].Body != "other chat" {
		t.Fatalf("conv 2 blocked by conv 1's rate limit: %v", b)
	}
	time.Sleep(30 * time.Millisecond)
	if len(cmds.sentBatches()) != 2 {
		t.Fatal("conv 1 resent before retry_after")
	}
	waitFor(t, "the resend after retry_after", func() bool { return len(cmds.sentBatches()) == 3 })
	if again := cmds.sentBatches()[2]; len(again) != 1 || again[0].ClientMsgID != first[0].ClientMsgID {
		t.Fatalf("resent %+v, want the same message", again)
	}
	if strings.Contains(out.String(), "round") {
		t.Fatalf("rate_limited counted as a failed round: %q", out.String())
	}
}

// TestEngineRejectedItemDropped: a rejected message is final: it leaves the outbox and does not
// block the conversation; the others of the batch are sent and the next batch goes.
func TestEngineRejectedItemDropped(t *testing.T) {
	e, cmds, out := newEngine(t, &memStore{}, EngineOptions{})
	e.Handle(Connected{})
	e.SendText(1, "first")
	e.SendText(1, "bad")
	e.SendText(1, "good")
	e.Handle(okAck(1, cmds.sentBatches()[0], 1))
	b := cmds.sentBatches()[1]
	e.SendText(1, "later")
	e.Handle(AckBatch{ConvID: 1, Items: []AckItem{
		{ClientMsgID: b[0].ClientMsgID, Status: AckRejected, Code: "id_reused"},
		{ClientMsgID: b[1].ClientMsgID, Status: AckOK, ServerID: 2},
	}})
	if p := e.st.Pending(1); len(p) != 1 || p[0].Body != "later" {
		t.Fatalf("outbox = %v, want only 'later'", bodies(p))
	}
	if last := cmds.sentBatches(); len(last) != 3 || last[2][0].Body != "later" {
		t.Fatalf("the next batch did not go after a rejection: %v", last)
	}
	if !strings.Contains(out.String(), "refused it (id_reused)") {
		t.Fatalf("rejection not shown: %q", out.String())
	}
}

// TestEngineRecallAlone (Ruling R2): a recall travels alone in its batch, so the texts before and
// after it go in other batches.
func TestEngineRecallAlone(t *testing.T) {
	e, cmds, _ := newEngine(t, &memStore{}, EngineOptions{})
	e.Handle(Connected{})
	e.SendText(1, "head")
	e.SendText(1, "a")
	e.Recall(1, 1)
	e.SendText(1, "b")
	for i := 0; i < 3; i++ {
		b := cmds.sentBatches()
		e.Handle(okAck(1, b[len(b)-1], int64(10*i+1)))
	}
	b := cmds.sentBatches()
	if len(b) != 4 || len(b[1]) != 1 || b[1][0].Body != "a" || len(b[2]) != 1 || b[2][0].Kind != KindRecall || b[3][0].Body != "b" {
		t.Fatalf("batches = %+v, want [head] [a] [recall] [b]", b)
	}
}

// TestTakeBatchBytes: a batch stops before the item that would take it over MaxBatchBytes; a single
// item bigger than that still goes alone (the server answers it).
func TestTakeBatchBytes(t *testing.T) {
	big := strings.Repeat("x", 30_000)
	p := []PendingMessage{{ClientMsgID: "1", Body: big}, {ClientMsgID: "2", Body: big}, {ClientMsgID: "3", Body: big}}
	if got := takeBatch(p, MaxBatch); len(got) != 2 {
		t.Fatalf("took %d items of 30 KB, want 2 (64 KB cap)", len(got))
	}
	huge := []PendingMessage{{ClientMsgID: "1", Body: strings.Repeat("x", 70_000)}, {ClientMsgID: "2", Body: "y"}}
	if got := takeBatch(huge, MaxBatch); len(got) != 1 {
		t.Fatalf("took %d, want the oversized item alone", len(got))
	}
}

// blockingStore blocks Save until released, to prove nothing is sent before the outbox is durable.
type blockingStore struct {
	memStore
	entered chan struct{}
	release chan struct{}
}

func (b *blockingStore) Save(s StateSnapshot) error {
	b.entered <- struct{}{}
	<-b.release
	return b.memStore.Save(s)
}

// TestEngineDoesNotSendBeforeDurableEnqueue: the offline-first rule. The message is in the saved
// outbox before anything touches the network, so a crash in between resends it with the same id.
func TestEngineDoesNotSendBeforeDurableEnqueue(t *testing.T) {
	store := &blockingStore{entered: make(chan struct{}, 1), release: make(chan struct{})}
	e, cmds, _ := newEngine(t, store, EngineOptions{})
	e.Handle(Connected{})
	done := make(chan struct{})
	go func() { defer close(done); e.SendText(1, "durable first") }()
	<-store.entered
	time.Sleep(100 * time.Millisecond)
	if n := len(cmds.sends()); n != 0 {
		t.Fatalf("%d frames sent while Save was still blocked", n)
	}
	close(store.release)
	<-done
	if got := cmds.sends(); len(got) != 1 || got[0].Body != "durable first" {
		t.Fatalf("sends after Save = %+v", got)
	}
}

// TestSendBatchOfflineSavesAll: 3 messages typed while offline must all be in the saved outbox
// file in typing order, so a restart still sends every one of them.
func TestSendBatchOfflineSavesAll(t *testing.T) {
	store := &memStore{}
	e, _, out := newEngine(t, store, EngineOptions{})
	e.sendBatch(4, nil) // empty batch must be a no-op, not a save or a print
	if out.String() != "" || store.saves != 0 {
		t.Fatalf("empty batch printed %q and saved %d times", out.String(), store.saves)
	}
	msgs := []PendingMessage{newPending(4), newPending(4), newPending(4)}
	for i := range msgs {
		msgs[i].Body = fmt.Sprintf("m%d", i)
	}
	e.sendBatch(4, msgs)
	if !strings.Contains(out.String(), "offline: 3 messages saved") {
		t.Fatalf("offline notice missing: %q", out.String())
	}
	reloaded, err := LoadState(store)
	if err != nil {
		t.Fatal(err)
	}
	p := reloaded.Pending(4)
	if len(p) != 3 {
		t.Fatalf("reloaded outbox has %d messages, want 3", len(p))
	}
	for i, m := range p {
		if m.Body != fmt.Sprintf("m%d", i) || m.ClientMsgID != msgs[i].ClientMsgID {
			t.Fatalf("outbox[%d] = %+v, want body m%d with its id", i, m, i)
		}
	}
	if e.last == nil || e.last.ClientMsgID != msgs[2].ClientMsgID {
		t.Fatal("resend target is not the last message of the batch")
	}
}

// openFake is a Crypto whose Open answers with a fixed plaintext or error.
type openFake struct {
	Crypto
	pt  []byte
	err error
}

func (f openFake) Open(context.Context, chat.Message) ([]byte, error) { return f.pt, f.err }

// TestOpenSealedRendersTextFileAndFailures: what the user reads for a sealed message: the text
// with a lock, the hidden file name/size/type, a notice when this device has no keys, and a
// "can't decrypt" line (not a crash, not garbage) for a message sealed for someone else.
func TestOpenSealedRendersTextFileAndFailures(t *testing.T) {
	e, _, _ := newEngine(t, &memStore{}, EngineOptions{})
	m := chat.Message{ConvID: 1, ServerID: 1, Sender: "alice", SenderDevice: "phone", Sealed: []byte("x")}
	if got := e.openSealed(m); !strings.Contains(got, "no keys yet") {
		t.Fatalf("keyless device: %q", got)
	}
	e.SetCrypto(openFake{pt: []byte(`{"t":"xem cái này","f":{"name":"menu.pdf","mime":"application/pdf","size":42}}`)})
	if got, want := e.openSealed(m), "🔒 xem cái này 📎 menu.pdf (42 bytes, application/pdf, encrypted)"; got != want {
		t.Fatalf("openSealed = %q, want %q", got, want)
	}
	e.SetCrypto(openFake{pt: []byte("not json")})
	if got := e.openSealed(m); got != "🔒 not json" {
		t.Fatalf("non-JSON plaintext: %q", got)
	}
	e.SetCrypto(openFake{err: errors.New("no key from that device")})
	if got := e.openSealed(m); !strings.HasPrefix(got, "🔒 (can't decrypt:") {
		t.Fatalf("non-member read the message: %q", got)
	}
}

// deadDirectory answers like a device whose key directory is down: conv 1 was seen encrypted, no
// other conversation was, no mode lookup works and nothing can be sealed.
type deadDirectory struct{ Crypto }

func (deadDirectory) WasE2EE(conv int64) bool { return conv == 1 }
func (deadDirectory) IsE2EE(context.Context, int64) (bool, error) {
	return false, errors.New("key directory down")
}
func (deadDirectory) Seal(context.Context, int64, []byte) ([]byte, error) {
	return nil, errors.New("key directory down")
}

// TestSendSurvivesADeadKeyDirectory (found by e2e drill 5 on this branch): the core that serves
// /keys froze mid-burst, the mode lookup timed out, and sealIfE2EE refused the message, which
// was then never queued: one of 200 typed messages vanished and the burst still "completed".
// Typed input must never be lost. A conversation never seen encrypted goes out plain (the server
// refuses plaintext in an E2EE conversation, so that stays safe); one known to be encrypted is
// retried, never downgraded, and only reported failed after the retries.
func TestSendSurvivesADeadKeyDirectory(t *testing.T) {
	e, _, _ := newEngine(t, &memStore{}, EngineOptions{})
	e.SetCrypto(deadDirectory{})
	defer func(old time.Duration) { sealRetryMax = old }(sealRetryMax)
	sealRetryMax = 300 * time.Millisecond

	plain := newPending(2)
	plain.Body = "conv 2 was never encrypted"
	if !e.sealIfE2EE(&plain, SealedContent{Text: plain.Body}) || plain.Body == "" || len(plain.Sealed) != 0 {
		t.Fatalf("a plain conversation's message was refused or altered while the directory was down: %+v", plain)
	}
	secret := newPending(1)
	secret.Body = "must never go out in clear"
	if e.sealIfE2EE(&secret, SealedContent{Text: secret.Body}) {
		t.Fatalf("an E2EE conversation's message went out although it could not be sealed: %+v", secret)
	}
}
