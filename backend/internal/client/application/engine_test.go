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
	mu     sync.Mutex
	sent   []PendingMessage
	diffs  []int64 // getDifference pts asked
	hist   []int64 // conversations whose history was asked
	reads  []int64
	nDeliv int
}

func (f *fakeCmds) Send(m PendingMessage) error {
	f.mu.Lock()
	f.sent = append(f.sent, m)
	f.mu.Unlock()
	return nil
}
func (f *fakeCmds) SendBatch(_ int64, ms []PendingMessage) error {
	for _, m := range ms {
		f.Send(m)
	}
	return nil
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

// TestEngineRetriesOutOfOrderFromExpect: the server says it expects dev_seq 3 for the head. The
// Engine renumbers the conversation's queue from 3 and resends it after the backoff.
func TestEngineRetriesOutOfOrderFromExpect(t *testing.T) {
	e, cmds, _ := newEngine(t, &memStore{}, EngineOptions{RetryBackoff: func(int) time.Duration { return time.Millisecond }})
	e.Handle(Connected{})
	e.SendText(1, "A")
	e.SendText(1, "B")
	first := cmds.sends()
	if len(first) != 2 || first[0].DevSeq != 1 || first[1].DevSeq != 2 {
		t.Fatalf("first sends = %+v, want A(1) B(2)", first)
	}
	e.Handle(SendFailed{Ref: first[0].ClientMsgID, Code: "out_of_order", Expect: 3})
	waitFor(t, "the resend", func() bool { return len(cmds.sends()) >= 4 })
	again := cmds.sends()[2:]
	if again[0].ClientMsgID != first[0].ClientMsgID || again[0].DevSeq != 3 || again[1].ClientMsgID != first[1].ClientMsgID || again[1].DevSeq != 4 {
		t.Fatalf("resent %+v, want A and B again as dev_seq 3 and 4", again)
	}
}

// TestEnginePumpsWithinWindow: no more than DefaultWindow messages of one conversation are in
// flight; an ACK lets the next one go.
func TestEnginePumpsWithinWindow(t *testing.T) {
	e, cmds, _ := newEngine(t, &memStore{}, EngineOptions{})
	e.Handle(Connected{})
	for i := range DefaultWindow + 4 {
		e.SendText(1, fmt.Sprint("m", i))
	}
	sent := cmds.sends()
	if len(sent) != DefaultWindow {
		t.Fatalf("%d messages in flight, want the window of %d", len(sent), DefaultWindow)
	}
	e.Handle(Accepted{ClientMsgID: sent[0].ClientMsgID, ConvID: 1, Seq: 1})
	if got := cmds.sends(); len(got) != DefaultWindow+1 || got[DefaultWindow].Body != fmt.Sprint("m", DefaultWindow) {
		t.Fatalf("after one ACK sends = %d, want the next queued message to go", len(got))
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
// file with consecutive dev_seq, so a restart still sends every one of them.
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
		if m.Body != fmt.Sprintf("m%d", i) || m.DevSeq != int64(i+1) {
			t.Fatalf("outbox[%d] = %+v, want body m%d dev_seq %d", i, m, i, i+1)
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
