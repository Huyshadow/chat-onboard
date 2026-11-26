package application

import (
	"fmt"
	"math/rand/v2"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/domain/chat"
)

// The Engine is the reference client's logic, the same shape DeskFlow's chat process will have
// (artifact §8): a local store (sync cursors + a persisted outbox + dev_seq counters), a pipelined
// per-conversation send window with go-back-N, and SYNC to repair anything missed. It knows
// nothing about sockets, files or terminals: events come in through Handle, frames go out through
// Commands, and what the user sees goes through Output.

// DefaultWindow is how many messages of one conversation may be in flight at once. 1 means
// strict one-at-a-time (always correct, slow on a laggy network); larger windows pipeline,
// and the server's dev_seq check keeps them in order.
const DefaultWindow = 8

// MaxSendRetries is how many fast go-back rounds (with growing backoff) a conversation gets
// without progress. After that it keeps retrying every SlowRetry: giving up for good would
// freeze the conversation on a healthy socket that never reconnects (review 2, finding #3).
const MaxSendRetries = 5

// SyncPageSize is the server's SYNC page size. A full page means "ask again". It repeats
// contract/proto.SyncPageSize (an application package cannot import the contract); a test in the
// TCP adapter keeps the two equal.
const SyncPageSize = 200

// The error codes the Engine acts on, repeated from contract/proto for the same reason (and
// pinned by the same test).
const (
	codeRetry       = "retry"
	codeOutOfOrder  = "out_of_order"
	codeRateLimited = "rate_limited"
)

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
	Window       int           // max unACKed messages per conversation; 0 = DefaultWindow
	Lag          time.Duration // simulated network delay; only shown in the burst timing line
	// RetryBackoff and SlowRetry are the go-back waits; nil and 0 mean Backoff and 30s. Tests shrink them.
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
}

// NewEngine builds an Engine over a loaded State. crypto may be nil (no E2EE yet; SetCrypto adds it
// once the keys are loaded).
func NewEngine(st *State, cmds Commands, out Output, crypto Crypto, opt EngineOptions) *Engine {
	if opt.Window <= 0 {
		opt.Window = DefaultWindow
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
// audit Q2: these were seven parallel maps keyed by conversation, each with its own lock dance).
// The first four belong to one socket and are reset on every (re)connect; the last three
// survive reconnects on purpose.
type convFlight struct {
	inflight  []string // ids sent on this socket and not yet ACKed, oldest first
	retries   int      // go-back rounds since the last ACK
	goingBack bool     // a go-back is already scheduled (debounce)
	syncing   bool     // a SYNC is outstanding (at most one per conversation)

	maxSeen    int64       // highest seq known to exist (DELIVER, ACK, inbox): kept across reconnects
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

// Handle runs one event. It is called from one goroutine at a time per socket (the read loop).
func (e *Engine) Handle(ev Event) {
	switch ev := ev.(type) {
	case Accepted:
		e.out.Printf("✓ sent  conv %d #%d", ev.ConvID, ev.Seq)
		e.finish(ev.ConvID, ev.ClientMsgID)
		e.accept(chat.Message{ConvID: ev.ConvID, ServerID: ev.Seq, Sender: e.opt.User, SenderDevice: e.opt.Device}, false)
	case Delivered:
		e.accept(ev.Message, true)
	case ReceiptEvent:
		e.out.Receipt(ev.Receipt)
	case SyncResult:
		e.onSyncResult(ev)
	case InboxResult:
		for _, it := range ev.Items {
			e.out.Printf("  inbox conv %d: last #%d, read #%d, unread %d (this device has #%d)",
				it.ConvID, it.LastSeq, it.ReadSeq, it.Unread, e.st.Cursor(it.ConvID))
			if it.LastSeq > e.st.Cursor(it.ConvID) {
				e.noteSeen(it.ConvID, it.LastSeq)
				e.RequestSync(it.ConvID)
			}
		}
	case SendFailed:
		e.out.Printf("! error %s %s %s", ev.Code, ev.Ref, ev.Message)
		if ev.Code == codeRetry || ev.Code == codeOutOfOrder || ev.Code == codeRateLimited {
			e.onSendFailed(ev)
			return
		}
		// forbidden / bad_request will never succeed. Drop the message so it doesn't block
		// every later message in its conversation (head-of-line blocking forever).
		if m, ok := e.st.Find(ev.Ref); ok {
			e.out.Printf("· dropped %s: server refused it (%s)", ev.Ref[:8], ev.Code)
			e.finish(m.ConvID, ev.Ref)
		}
	case SyncFailed:
		e.out.Printf("! error %s %s %s", ev.Code, "", ev.Message)
		if ev.ConvID > 0 {
			e.onSyncFailed(ev)
		}
	case Connected:
		e.setOnline(true)
		e.pumpAll()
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
		f.inflight, f.retries, f.goingBack, f.syncing = nil, 0, false, false
	}
	e.mu.Unlock()
}

// Stop cancels armed timers. Timer.Stop doesn't wait for a callback that already fired, so one
// DELIVERED write can still race the caller's return; it finds the connection cleared and returns
// an offline error, which is harmless.
func (e *Engine) Stop() {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, f := range e.flights {
		if f.delivering != nil {
			f.delivering.Stop()
			f.delivering = nil
		}
	}
}

// onSendFailed handles "retry" and "out_of_order" for a message in flight. Both mean "nothing
// was committed for this one", and both are answered with go-back-N: after a backoff, resend
// the conversation's queue from its oldest unACKed message. Messages behind the failed one
// were probably refused too (out_of_order), so resending all of them in order is exactly
// right; any that did commit are answered by dedupe.
//
// One special case: a message the server refused for good (forbidden) was dropped from the
// queue, leaving a hole in our numbering. The next message, now the head, is refused with
// expect = the dropped number. We renumber the queue from expect to close the hole.
//
// Why this renumber is safe, stated precisely (an earlier version overclaimed): every copy
// sent with the OLD numbers went out on this socket before the renumbered copies, and the CS
// handles one socket's frames in order, so all old copies are judged first. They can't
// commit (their predecessor, the dropped message, never will), and once the renumbered ones
// start committing, any stray old copy carries an id that dedupe recognises. Lost state is
// NOT handled by renumbering: a lost state file means a new incarnation (State.Inc) that
// starts its own count at 1, because guessing the old count while old copies are in flight
// let one commit out of order (review 2, finding #1).
func (e *Engine) onSendFailed(ev SendFailed) {
	m, ok := e.st.Find(ev.Ref)
	if !ok {
		return
	}
	conv := m.ConvID
	if ev.Code == codeOutOfOrder {
		if head, _ := e.st.Head(conv); head.ClientMsgID == ev.Ref && head.DevSeq != ev.Expect {
			e.out.Printf("· conv %d: server expects dev_seq %d, renumbering queue (was %d)", conv, ev.Expect, head.DevSeq)
			e.st.Renumber(conv, ev.Expect)
			e.st.SaveLazy()
		}
	}
	e.goBack(conv, time.Duration(ev.RetryAfterMs)*time.Millisecond)
}

// goBack schedules one resend-from-the-oldest for conv, after at least minWait (the server's
// retry_after_ms for rate_limited, ZL-M6). Debounced: a window of 8 refused messages produces 8
// errors but only one go-back.
//
// The timer remembers the connection generation it was scheduled on. If the socket was replaced
// meanwhile, the new connection already resent everything (setOnline resets the window), so the
// old timer does nothing instead of clobbering the new connection's state (finding #4).
func (e *Engine) goBack(conv int64, minWait time.Duration) {
	e.mu.Lock()
	if e.flight(conv).goingBack {
		e.mu.Unlock()
		return
	}
	n := e.flight(conv).retries + 1
	e.flight(conv).retries = n
	gen := e.gen
	e.flight(conv).goingBack = true
	e.mu.Unlock()
	wait := e.opt.SlowRetry
	if n <= MaxSendRetries {
		wait = e.opt.RetryBackoff(n - 1)
		if minWait > 0 {
			wait = minWait // the server said exactly when there will be room; no need to guess
		}
		e.out.Printf("· conv %d: resending from the oldest unACKed message in %s (round %d/%d)", conv, wait.Round(100*time.Millisecond), n, MaxSendRetries)
	} else {
		e.out.Printf("· conv %d: still failing after %d rounds; retrying every %s", conv, MaxSendRetries, e.opt.SlowRetry)
	}
	time.AfterFunc(wait, func() {
		e.mu.Lock()
		if e.gen != gen {
			e.mu.Unlock()
			return
		}
		e.flight(conv).goingBack = false
		e.flight(conv).inflight = nil
		e.mu.Unlock()
		e.pump(conv)
	})
}

// finish removes a message from the outbox (ACKed or refused for good), saves, and lets the
// window slide: the next queued message of that conversation may go.
func (e *Engine) finish(conv int64, id string) {
	if e.st.Ack(id) {
		e.st.SaveLazy() // losing an ACK removal costs one resend, which dedupe answers
	}
	e.mu.Lock()
	e.flight(conv).inflight = remove(e.flight(conv).inflight, id)
	e.flight(conv).retries = 0
	b := e.flight(conv).burst
	e.mu.Unlock()
	if _, more := e.st.Head(conv); b != nil && !more {
		e.mu.Lock()
		e.flight(conv).burst = nil
		e.mu.Unlock()
		e.out.Printf("⏱ burst of %d in conv %d: all ACKed in %s (window %d, lag %s)",
			b.n, conv, time.Since(b.start).Round(time.Millisecond), e.opt.Window, e.opt.Lag)
	}
	e.pump(conv)
}

// remove returns ids without id.
func remove(ids []string, id string) []string {
	out := ids[:0]
	for _, x := range ids {
		if x != id {
			out = append(out, x)
		}
	}
	return out
}

// pump fills the conversation's window: it sends queued messages, oldest first, until Window
// of them are in flight. With Window = 1 this is the old one-at-a-time queue.
//
// Pipelining is safe only because of dev_seq: if message 3 reaches the server while 2 was
// refused (failover), the server answers "out_of_order" for 3 instead of committing it, so
// the conversation can never end up as 1, 3, 2. The client just goes back and resends 2, 3.
// This is TCP's sliding window and go-back-N, at the message level.
func (e *Engine) pump(conv int64) {
	pending := e.st.Pending(conv)
	e.mu.Lock()
	if !e.online || e.flight(conv).goingBack {
		e.mu.Unlock()
		return
	}
	sent := map[string]bool{}
	for _, id := range e.flight(conv).inflight {
		sent[id] = true
	}
	var toSend []PendingMessage
	for _, m := range pending {
		if len(e.flight(conv).inflight) >= e.opt.Window {
			break
		}
		if sent[m.ClientMsgID] {
			continue
		}
		e.flight(conv).inflight = append(e.flight(conv).inflight, m.ClientMsgID)
		toSend = append(toSend, m)
	}
	e.mu.Unlock()
	switch len(toSend) {
	case 0:
	case 1:
		e.cmds.Send(toSend[0]) // on an error the socket is gone; Disconnected resets the window, reconnect resends
	default:
		e.cmds.SendBatch(conv, toSend)
	}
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

// accept runs one message through the cursor rules. On a Gap it asks SYNC from the cursor,
// which returns the missing range AND this message again; Duplicate then drops the copy.
// show=false is used for our own ACK: we already printed "sent", only the cursor matters.
func (e *Engine) accept(m chat.Message, show bool) {
	e.noteSeen(m.ConvID, m.ServerID)
	switch e.st.Apply(m.ConvID, m.ServerID) {
	case Next:
		text := m.Body
		if show && len(m.Sealed) > 0 {
			text, m.Attachment = e.openSealed(m), nil // decrypted once, when it is next in order
		} else if show {
			text = e.flagPlaintext(m)
		}
		if show {
			e.out.Message(m, text)
			e.scheduleDelivered(m.ConvID)
		}
		e.st.SaveLazy() // a lost cursor only means a re-SYNC
	case Gap:
		if e.RequestSync(m.ConvID) {
			e.out.Printf("· gap in conv %d: have #%d, got #%d → SYNC", m.ConvID, e.st.Cursor(m.ConvID), m.ServerID)
		}
	case Duplicate:
	}
}

// noteSeen remembers the highest seq we know exists in conv (from a DELIVER, an ACK, or the
// inbox), so after a SYNC page we can tell whether we're caught up.
func (e *Engine) noteSeen(conv, seq int64) {
	e.mu.Lock()
	e.flight(conv).maxSeen = max(e.flight(conv).maxSeen, seq)
	e.mu.Unlock()
}

// RequestSync sends SYNC(from = cursor) unless one is already outstanding for conv, and
// reports whether it sent one. One-in-flight is what stops a storm: 50 DELIVERs arriving
// during a gap would otherwise trigger 50 identical SYNCs, each answer re-triggering more.
// The gaps aren't lost: onSyncResult checks maxSeen and asks again if still behind.
func (e *Engine) RequestSync(conv int64) bool {
	e.mu.Lock()
	if e.flight(conv).syncing {
		e.mu.Unlock()
		return false
	}
	e.flight(conv).syncing = true
	e.mu.Unlock()
	if e.cmds.Sync(conv, e.st.Cursor(conv)) != nil {
		e.mu.Lock()
		e.flight(conv).syncing = false
		e.mu.Unlock()
		return false
	}
	return true
}

// onSyncResult applies one SYNC page.
//
// Hole rule: if this page answers our CURRENT cursor and its first message is beyond
// cursor+1, the seqs in between are not in the Log. The Log is the source of truth, so they
// don't exist (a bug, data loss, a manual delete). We move past them with a warning. Without
// this rule the client asks for the hole forever; we hit exactly that in demo 5.
//
// Then we ask again only if the server said the page was cut (More, ZL-M6: pages are bounded by
// bytes too, so a short page can still be cut), the page was full, or newer seqs are known to
// exist AND this page moved the cursor. Every branch but More requires progress, which
// guarantees the loop ends; More only comes with a non-empty page, which is progress too.
func (e *Engine) onSyncResult(r SyncResult) {
	e.mu.Lock()
	e.flight(r.ConvID).syncing = false
	e.mu.Unlock()
	before := e.st.Cursor(r.ConvID)
	if len(r.Messages) > 0 && r.FromSeq == before && r.Messages[0].ServerID > before+1 {
		e.out.Printf("! conv %d: the Log has no #%d..#%d; skipping the hole", r.ConvID, before+1, r.Messages[0].ServerID-1)
		e.st.SkipTo(r.ConvID, r.Messages[0].ServerID-1)
	}
	for _, m := range r.Messages {
		e.accept(m, true)
	}
	for _, rc := range r.Receipts {
		e.out.Receipt(rc)
	}
	after := e.st.Cursor(r.ConvID)
	e.mu.Lock()
	behind := e.flight(r.ConvID).maxSeen > after
	e.mu.Unlock()
	if (r.More && after > before) || len(r.Messages) == SyncPageSize || (behind && after > before) {
		e.RequestSync(r.ConvID)
	}
}

// onSyncFailed handles an ERROR for a SYNC (ZL-M6, audit C1). The SYNC of that conversation is
// no longer outstanding, so its flag is cleared; before this fix the flag stayed set after one
// failed SYNC on a healthy socket, every later gap was silently ignored, and the conversation
// froze until a reconnect. A "retry" asks again after a backoff; anything else (forbidden) is
// final, and the next gap or INBOX will try again if it ever becomes possible.
func (e *Engine) onSyncFailed(ev SyncFailed) {
	e.mu.Lock()
	e.flight(ev.ConvID).syncing = false
	gen := e.gen
	e.mu.Unlock()
	if ev.Code != codeRetry {
		return
	}
	time.AfterFunc(e.opt.RetryBackoff(0), func() {
		e.mu.Lock()
		stale := e.gen != gen
		e.mu.Unlock()
		if !stale {
			e.RequestSync(ev.ConvID)
		}
	})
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

// Recall queues a recall of the sender's own message ref in conv. It is a SEND in every other way,
// so it gets dedupe, dev_seq order and the outbox for free.
func (e *Engine) Recall(conv, ref int64) {
	m := newPending(conv)
	m.Kind, m.RefSeq = KindRecall, ref
	e.send(m)
}

// Resend writes the last queued message again with the SAME client_msg_id (a demo of dedupe).
func (e *Engine) Resend() {
	e.mu.Lock()
	last := e.last
	e.mu.Unlock()
	if last == nil {
		e.out.Printf("nothing sent yet")
		return
	}
	e.out.Printf("· resending %s with the SAME client_msg_id", last.ClientMsgID[:8])
	e.cmds.Send(*last)
}

// MarkRead tells the server this user has read conv up to the device's cursor.
func (e *Engine) MarkRead(conv int64) {
	e.cmds.Read(conv, e.st.Cursor(conv))
	e.out.Printf("· marked conv %d read up to #%d", conv, e.st.Cursor(conv))
}

// RequestInbox asks the server for the conversation list.
func (e *Engine) RequestInbox() { e.cmds.Inbox() }
