package application

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/domain/chat"
)

// The Engine is the reference client's logic, the same shape DeskFlow's chat process will have
// (artifact §8): a local store (pts, per-conversation cursors, a persisted outbox), a per-conversation
// send queue with ONE SEND_BATCH in flight (v6, spec §6.1), and an inbound queue that applies the
// user's update log in pts order, calling getDifference for anything missed (v5). It knows nothing
// about sockets, files or terminals: events come in through Handle, frames go out through
// Commands, and what the user sees goes through Output.

// SEND_BATCH limits (repeat contract/proto.MaxBatchMsgs / MaxBatchBytes; a test in the TCP adapter
// keeps them equal): a batch carries at most MaxBatch messages and MaxBatchBytes of items, each
// measured as its JSON encoding.
const (
	MaxBatch      = 12
	MaxBatchBytes = 64 << 10
)

// MaxSendRetries is how many fast resends (with growing backoff) a conversation's batch gets
// without progress. After that it keeps retrying every SlowRetry: giving up for good would
// freeze the conversation on a healthy socket that never reconnects (review 2, finding #3).
const MaxSendRetries = 5

// KindRecall is PendingMessage.Kind for a recall (repeats contract/proto.KindRecall).
const KindRecall = "recall"

// DeliveredEvery bounds DELIVERED to one frame per conversation per interval (spec decision
// 12). A variable so tests can shrink it.
var DeliveredEvery = 500 * time.Millisecond

// Backoff returns 1s, 2s, 4s, 8s, 16s, 16s… with "equal jitter": half fixed, half random.
// Without the random half, 50,000 clients dropped by one dead CS would all retry at the same
// instant and knock over the next CS (thundering herd, artifact §3).
func Backoff(attempt int) time.Duration {
	base := time.Second << min(attempt, 4)
	return base/2 + rand.N(base/2)
}

// EngineOptions are the settings the logic reads.
type EngineOptions struct {
	User, Device string
	Batch        int           // max messages per SEND_BATCH; 0 = MaxBatch (1 = one at a time)
	Lag          time.Duration // simulated network delay; only shown in the burst timing line
	// RetryBackoff and SlowRetry are the resend waits; nil and 0 mean Backoff and 30s. Tests shrink them.
	RetryBackoff func(attempt int) time.Duration
	SlowRetry    time.Duration
}

// Engine is one device's client logic.
type Engine struct {
	st   *State
	cmds Commands
	out  Output
	opt  EngineOptions

	mu      sync.Mutex
	online  bool
	flights map[int64]*convFlight // per-conversation network state; read and write only through flight()
	gen     uint64                // connection generation; bumps on every Connected and Disconnected
	last    *PendingMessage
	crypto  Crypto // end-to-end encryption, once keys are loaded (ZL-M7); nil until then

	in inbound // the receive side: updates in pts order (inbound.go)
}

// NewEngine builds an Engine over a loaded State. crypto may be nil (no E2EE yet; SetCrypto adds it
// once the keys are loaded).
func NewEngine(st *State, cmds Commands, out Output, crypto Crypto, opt EngineOptions) *Engine {
	if opt.Batch <= 0 || opt.Batch > MaxBatch {
		opt.Batch = MaxBatch
	}
	if opt.RetryBackoff == nil {
		opt.RetryBackoff = Backoff
	}
	if opt.SlowRetry <= 0 {
		opt.SlowRetry = 30 * time.Second
	}
	return &Engine{st: st, cmds: cmds, out: out, opt: opt, flights: map[int64]*convFlight{}, crypto: crypto}
}

// convFlight is everything the client tracks for one conversation besides what State saves (ZL-M6,
// audit Q2). The first three belong to one socket and are reset on every (re)connect; the last two
// survive reconnects on purpose.
type convFlight struct {
	inflight []string // ids of the one SEND_BATCH on this socket not yet answered, in order
	retries  int      // resends since the last answered batch
	waiting  bool     // a resend is scheduled (rate_limited / retry): send nothing until it fires

	burst      *burst      // running `burst` measurement, nil if none
	delivering *time.Timer // armed DELIVERED timer, nil if none
}

// burst is a running `burst <conv> <n>` measurement.
type burst struct {
	start time.Time
	n     int
}

// flight returns conv's state, creating it on first use. The caller must hold e.mu.
func (e *Engine) flight(conv int64) *convFlight {
	f := e.flights[conv]
	if f == nil {
		f = &convFlight{}
		e.flights[conv] = f
	}
	return f
}

// SetCrypto installs the device's keys once they are loaded.
func (e *Engine) SetCrypto(c Crypto) {
	e.mu.Lock()
	e.crypto = c
	e.mu.Unlock()
}

// Crypto returns the device's Crypto once it is ready, or nil.
func (e *Engine) Crypto() Crypto {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.crypto
}

// Handle runs one event. Socket events come from one goroutine (the read loop); the answers to
// getDifference and history come from the HTTP call's goroutine, and the inbound queue serializes
// them (inbound.go).
func (e *Engine) Handle(ev Event) {
	switch ev := ev.(type) {
	case AckBatch:
		e.onAckBatch(ev)
	case Pushed:
		e.receive(ev.Updates)
	case SyncNeeded:
		e.out.Printf("· the server dropped pushes up to pts %d → getDifference", ev.Pts)
		e.Sync()
	case DifferenceResult:
		e.onDifference(ev)
	case DifferenceFailed:
		e.onDifferenceFailed(ev)
	case HistoryResult:
		e.onHistory(ev)
	case ReceiptEvent:
		e.out.Receipt(ev.Receipt)
	case ReadAcked:
		if ev.Pts > 0 { // my own read update: only the pts moves
			e.receive([]chat.Update{{Pts: ev.Pts, PtsCount: max(ev.PtsCount, 1), Kind: chat.UpdateRead, ConvID: ev.ConvID, ServerID: ev.UpTo}})
		}
	case RequestFailed:
		e.out.Printf("! error %s %s", ev.Code, ev.Message)
	case Connected:
		e.setOnline(true)
		e.pumpAll()
		e.Sync() // what did I miss while away?
	case Disconnected:
		e.setOnline(false)
	}
}

// setOnline records the socket coming up or going away. A new socket starts with nothing in
// flight: whatever was on the old socket may or may not have arrived, so every queue is sent
// again from its oldest message on the new one (dedupe makes that safe), and the retry
// budgets start fresh.
func (e *Engine) setOnline(on bool) {
	e.mu.Lock()
	e.online = on
	e.gen++
	e.mu.Unlock()
	e.resetFlight()
}

// resetFlight forgets everything "in flight": used at start and on every (re)connect.
func (e *Engine) resetFlight() {
	e.mu.Lock()
	for _, f := range e.flights {
		f.inflight, f.retries, f.waiting = nil, 0, false
	}
	e.mu.Unlock()
}

// Stop cancels armed timers. Timer.Stop doesn't wait for a callback that already fired, so one
// DELIVERED write can still race the caller's return; it finds the connection cleared and returns
// an offline error, which is harmless.
func (e *Engine) Stop() {
	e.stopInbound()
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, f := range e.flights {
		if f.delivering != nil {
			f.delivering.Stop()
			f.delivering = nil
		}
	}
}

// onAckBatch handles the ACK_BATCH of conv's batch in flight. rate_limited and retry committed
// nothing: the same batch goes again, same ids, same order, after the server's retry_after (not
// counted as a fail, Ruling R8) or the backoff. Otherwise each message has its verdict: ok and dup
// leave the outbox and their pts fills the inbound queue, rejected is final and dropped so it does
// not block the conversation; then the next batch goes.
func (e *Engine) onAckBatch(ev AckBatch) {
	conv := ev.ConvID
	switch ev.Status {
	case BatchRateLimit:
		e.out.Printf("· conv %d: rate limited; resending the same batch in %dms", conv, ev.RetryAfterMs)
		e.resendLater(conv, max(time.Duration(ev.RetryAfterMs)*time.Millisecond, time.Millisecond), false)
		return
	case BatchRetry:
		e.out.Printf("! conv %d: the server could not save the batch; resending it", conv)
		e.resendLater(conv, 0, true)
		return
	}
	var own []chat.Update
	changed := false
	for _, it := range ev.Items {
		switch it.Status {
		case AckOK, AckDup:
			e.out.Printf("✓ sent  conv %d #%d", conv, it.ServerID)
			if it.Pts > 0 { // no Message: our own, already shown as sent
				own = append(own, chat.Update{Pts: it.Pts, PtsCount: max(it.PtsCount, 1), Kind: chat.UpdateMessage, ConvID: conv, ServerID: it.ServerID})
			}
		default:
			e.out.Printf("· dropped %s: server refused it (%s)", it.ClientMsgID[:min(8, len(it.ClientMsgID))], it.Code)
		}
		changed = e.st.Ack(it.ClientMsgID) || changed
	}
	if changed {
		e.st.SaveLazy() // losing an ACK removal costs one resend, which dedupe answers
	}
	e.mu.Lock()
	f := e.flight(conv)
	f.inflight, f.retries = nil, 0
	b := f.burst
	e.mu.Unlock()
	if _, more := e.st.Head(conv); b != nil && !more {
		e.mu.Lock()
		e.flight(conv).burst = nil
		e.mu.Unlock()
		e.out.Printf("⏱ burst of %d in conv %d: all ACKed in %s (batches of %d, lag %s)",
			b.n, conv, time.Since(b.start).Round(time.Millisecond), e.opt.Batch, e.opt.Lag)
	}
	if len(own) > 0 {
		e.receive(own)
	}
	e.pump(conv)
}

// resendLater schedules the same batch of conv again after wait (0: the backoff of this round).
// counted rounds grow the backoff; rate_limited is not a fail and does not count (Ruling R8).
//
// The timer remembers the connection generation it was scheduled on. If the socket was replaced
// meanwhile, the new connection already resent everything (setOnline resets the queue), so the
// old timer does nothing instead of clobbering the new connection's state (finding #4).
func (e *Engine) resendLater(conv int64, wait time.Duration, counted bool) {
	e.mu.Lock()
	f := e.flight(conv)
	if f.waiting {
		e.mu.Unlock()
		return
	}
	if counted {
		f.retries++
	}
	n := f.retries
	gen := e.gen
	f.waiting = true
	e.mu.Unlock()
	if wait == 0 {
		wait = e.opt.SlowRetry
		if n <= MaxSendRetries {
			wait = e.opt.RetryBackoff(max(n-1, 0))
			e.out.Printf("· conv %d: resending the batch in %s (round %d/%d)", conv, wait.Round(100*time.Millisecond), n, MaxSendRetries)
		} else {
			e.out.Printf("· conv %d: still failing after %d rounds; retrying every %s", conv, MaxSendRetries, e.opt.SlowRetry)
		}
	}
	time.AfterFunc(wait, func() {
		e.mu.Lock()
		if e.gen != gen {
			e.mu.Unlock()
			return
		}
		f := e.flight(conv)
		f.waiting, f.inflight = false, nil
		e.mu.Unlock()
		e.pump(conv)
	})
}

// pump sends conv's next batch if none is in flight: the oldest pending messages, at most
// opt.Batch of them and MaxBatchBytes in all; a recall travels alone (Ruling R2). One batch in
// flight per conversation is what keeps a device's messages in typing order without dev_seq: the
// next batch leaves only after the server answered this one (spec §6.1, diagram "if nothing in
// flight"). Conversations don't wait for each other.
func (e *Engine) pump(conv int64) {
	pending := e.st.Pending(conv)
	e.mu.Lock()
	f := e.flight(conv)
	if !e.online || f.waiting || len(f.inflight) > 0 || len(pending) == 0 {
		e.mu.Unlock()
		return
	}
	batch := takeBatch(pending, e.opt.Batch)
	for _, m := range batch {
		f.inflight = append(f.inflight, m.ClientMsgID)
	}
	e.mu.Unlock()
	e.cmds.SendBatch(conv, batch) // on an error the socket is gone; Disconnected resets, reconnect resends
}

// takeBatch is the head of pending that fits one SEND_BATCH.
func takeBatch(pending []PendingMessage, maxN int) []PendingMessage {
	size := 0
	for i, m := range pending {
		if i == maxN || (m.Kind == KindRecall && i > 0) {
			return pending[:i]
		}
		size += ItemBytes(m)
		if i > 0 && size > MaxBatchBytes {
			return pending[:i]
		}
		if m.Kind == KindRecall {
			return pending[:1]
		}
	}
	return pending
}

// wireItem has the JSON shape of a SEND_BATCH item (contract/proto.SendItem), so ItemBytes measures
// what the server measures.
type wireItem struct {
	ClientMsgID string          `json:"client_msg_id"`
	Body        string          `json:"body"`
	Att         *wireAttachment `json:"attachment,omitempty"`
	Kind        string          `json:"kind,omitempty"`
	RefSeq      int64           `json:"ref_seq,omitempty"`
	Sealed      []byte          `json:"sealed,omitempty"`
}

type wireAttachment struct {
	MediaID string `json:"media_id"`
	Name    string `json:"name"`
	Size    int64  `json:"size"`
	Mime    string `json:"mime"`
	SHA256  string `json:"sha256"`
}

// ItemBytes is the size of m as a SEND_BATCH item: the length of its JSON encoding.
func ItemBytes(m PendingMessage) int {
	w := wireItem{ClientMsgID: m.ClientMsgID, Body: m.Body, Kind: m.Kind, RefSeq: m.RefSeq, Sealed: m.Sealed}
	if a := m.Attachment; a != nil {
		w.Att = &wireAttachment{MediaID: a.MediaID, Name: a.Name, Size: a.Size, Mime: a.Mime, SHA256: a.SHA256}
	}
	b, _ := json.Marshal(w)
	return len(b)
}

// pumpAll starts every conversation's queue, e.g. after (re)connecting or at startup with a
// persisted outbox.
func (e *Engine) pumpAll() {
	convs := e.st.PendingConvs()
	if len(convs) > 0 {
		e.out.Printf("· sending %d pending conversation queue(s) from the saved outbox", len(convs))
	}
	for _, conv := range convs {
		e.pump(conv)
	}
}

// scheduleDelivered tells the server, once the current burst settles, how far this device has
// stored conv. The first new message arms a timer; later ones ride on it; the frame carries the
// cursor at fire time. Offline is fine: the next message after reconnecting arms it again.
func (e *Engine) scheduleDelivered(conv int64) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.flight(conv).delivering != nil {
		return
	}
	e.flight(conv).delivering = time.AfterFunc(DeliveredEvery, func() {
		e.mu.Lock()
		e.flight(conv).delivering = nil
		e.mu.Unlock()
		e.cmds.Delivered(conv, e.st.Cursor(conv))
	})
}

// accept stores one message of conv in the device's per-conversation cursor. Updates arrive in pts
// order, so a message past cursor+1 is not a loss: the ones in between are simply not in this
// device's log (before it joined, or older than the history it loaded). The cursor jumps to it.
// show=false is used for our own ACK: we already printed "sent", only the cursor matters.
func (e *Engine) accept(m chat.Message, show bool) {
	v := e.st.Apply(m.ConvID, m.ServerID)
	if v == Gap {
		if show {
			e.out.Printf("· conv %d: #%d..#%d are not on this device (older history)", m.ConvID, e.st.Cursor(m.ConvID)+1, m.ServerID-1)
		}
		e.st.SkipTo(m.ConvID, m.ServerID-1)
		v = e.st.Apply(m.ConvID, m.ServerID)
	}
	if v != Next || !show {
		return
	}
	text := m.Body
	if len(m.Sealed) > 0 {
		text, m.Attachment = e.openSealed(m), nil // decrypted once, when it is next in order
	} else {
		text = e.flagPlaintext(m)
	}
	e.out.Message(m, text)
	e.scheduleDelivered(m.ConvID)
}

// newPending starts a message for conv with a fresh client_msg_id: the idempotency key is minted
// once, here, and reused by every retry of this message.
func newPending(conv int64) PendingMessage {
	return PendingMessage{ConvID: conv, ClientMsgID: uuid.NewString()}
}

// send is the offline-first rule (artifact §8): the message goes into the outbox and the
// outbox is SAVED before anything touches the network. From then on the message survives a
// dead socket, a failover and a quit; the network is only how it eventually gets delivered.
func (e *Engine) send(m PendingMessage) {
	m = e.st.Enqueue(m)
	if err := e.st.Save(); err != nil {
		e.out.Printf("! could not save outbox: %v", err)
	}
	e.mu.Lock()
	e.last = &m
	offline := !e.online
	e.mu.Unlock()
	if offline {
		e.out.Printf("· offline: message saved in the outbox, will send on reconnect")
		return
	}
	e.pump(m.ConvID)
}

// sendBatch is send for many messages of one conversation with ONE durable save: group commit,
// the trick a database's WAL uses (handbook ch05) so durability doesn't cost one fsync per message.
// Every message is in the outbox file, fsynced, before the first one is written to the socket.
func (e *Engine) sendBatch(conv int64, msgs []PendingMessage) {
	if len(msgs) == 0 {
		return
	}
	for i := range msgs {
		msgs[i] = e.st.Enqueue(msgs[i])
	}
	if err := e.st.Save(); err != nil {
		e.out.Printf("! could not save outbox: %v", err)
	}
	e.mu.Lock()
	e.last = &msgs[len(msgs)-1]
	offline := !e.online
	e.mu.Unlock()
	if offline {
		e.out.Printf("· offline: %d messages saved in the outbox, will send on reconnect", len(msgs))
		return
	}
	e.pump(conv)
}

// SendFile queues a message that REFERENCES an already uploaded file. The upload happens before,
// over HTTP, so typing is never blocked by a 200 MiB upload; this is the normal SEND that follows.
func (e *Engine) SendFile(conv int64, att chat.Attachment, caption string) {
	m := newPending(conv)
	m.Body, m.Attachment = caption, &att
	e.send(m)
}

// Burst queues n numbered messages in one batch and times how long they take to be ACKed.
func (e *Engine) Burst(conv int64, n int) {
	e.mu.Lock()
	e.flight(conv).burst = &burst{start: time.Now(), n: n}
	e.mu.Unlock()
	msgs := make([]PendingMessage, 0, n)
	for i := range n {
		m := newPending(conv)
		m.Body = fmt.Sprintf("burst %d/%d", i+1, n)
		if !e.sealIfE2EE(&m, SealedContent{Text: m.Body}) {
			continue
		}
		msgs = append(msgs, m)
	}
	e.sendBatch(conv, msgs)
}

// Recall queues a recall of the sender's own message ref in conv. It is a message in every other
// way, so it gets dedupe, order and the outbox for free; it travels alone in its batch.
func (e *Engine) Recall(conv, ref int64) {
	m := newPending(conv)
	m.Kind, m.RefSeq = KindRecall, ref
	e.send(m)
}

// Resend writes the last queued message again with the SAME client_msg_id (a demo of dedupe), as
// a batch of one once nothing of its conversation is in flight.
func (e *Engine) Resend() {
	e.mu.Lock()
	last := e.last
	if last == nil {
		e.mu.Unlock()
		e.out.Printf("nothing sent yet")
		return
	}
	f := e.flight(last.ConvID)
	if len(f.inflight) > 0 || f.waiting {
		e.mu.Unlock()
		e.out.Printf("· conv %d has a batch in flight; try again after its ACK_BATCH", last.ConvID)
		return
	}
	f.inflight = []string{last.ClientMsgID}
	m := *last
	e.mu.Unlock()
	e.out.Printf("· resending %s with the SAME client_msg_id", m.ClientMsgID[:min(8, len(m.ClientMsgID))])
	e.cmds.SendBatch(m.ConvID, []PendingMessage{m})
}

// MarkRead tells the server this user has read conv up to the device's cursor.
func (e *Engine) MarkRead(conv int64) {
	e.cmds.Read(conv, e.st.Cursor(conv))
	e.out.Printf("· marked conv %d read up to #%d", conv, e.st.Cursor(conv))
}
