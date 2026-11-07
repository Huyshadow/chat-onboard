// Package cli is zcli, the reference client. It is deliberately the same shape DeskFlow's
// chat process will have (artifact §8): one socket, a local store (sync cursors + a persisted
// outbox + dev_seq counters), a pipelined per-conversation send window with go-back-N, and
// SYNC to repair anything missed.
//
// Two goroutines:
//
//	connectLoop: dial → HELLO → read frames until the socket dies → backoff → repeat
//	readStdin:   turn your commands into frames
package cli

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	appclient "github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/ring"
)

// writeTimeout bounds one frame write on the socket. The lag simulator uses the same bound, so a
// delayed frame fails exactly like a direct one.
const writeTimeout = 5 * time.Second

// PingEvery must be well under the CS ReadTimeout (30s) and under typical mobile NAT idle
// timeouts. Real Chat adapts it per carrier (§2b.2); a fixed 10s is fine on a laptop.
const PingEvery = 10 * time.Second

// Options configure one zcli instance. Addrs lists CS nodes; the client rotates through
// them on reconnect, which is how it "fails over" when one CS dies.
type Options struct {
	User      string
	Device    string
	Addrs     []string
	StatePath string
	In        io.Reader
	Out       io.Writer
	Window    int           // max unACKed messages per conversation; 0 = DefaultWindow
	Lag       time.Duration // simulated one-way network delay on outgoing frames (demo)
	Token     string        // device token for HELLO and /media (ZL-M7 A9); "" when auth is off
	RingPick  bool          // order Addrs by consistent hashing of user/device instead of as given (ZL-M7 A11)
	TLS       *tls.Config   // dial the CS over TLS with this config; nil = plain TCP (ZL-M8)
}

// DefaultWindow is how many messages of one conversation may be in flight at once. 1 means
// strict one-at-a-time (always correct, slow on a laggy network); larger windows pipeline,
// and the server's dev_seq check keeps them in order.
const DefaultWindow = 8

// Client is one device's connection state.
type Client struct {
	opt   Options
	state *State

	mu      sync.Mutex
	conn    net.Conn
	w       io.Writer             // conn, or a lagWriter in front of it
	flights map[int64]*convFlight // per-conversation network state; read and write only through flight()
	gen     uint64                // connection generation; bumps on every setConn
	media   string                // media service base URL from HELLO_OK (ZL-M3)
	last    *proto.SendMsg
	crypto  appclient.Crypto // end-to-end encryption, once keys are loaded (ZL-M7)
	keysUp  sync.Once        // starts loading them on the first HELLO_OK that names a media URL

	outMu sync.Mutex
}

// convFlight is everything zcli tracks for one conversation besides what State saves (ZL-M6,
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

// flight returns conv's state, creating it on first use. The caller must hold c.mu.
func (c *Client) flight(conv int64) *convFlight {
	f := c.flights[conv]
	if f == nil {
		f = &convFlight{}
		c.flights[conv] = f
	}
	return f
}

// errOffline is returned when a command needs the socket and there is none right now.
var errOffline = errors.New("offline")

// Run starts the client and blocks until the user types quit, stdin closes, or ctx ends.
// When it returns, nothing of the client is still running.
func Run(ctx context.Context, opt Options) error {
	st, err := LoadState(opt.StatePath)
	if err != nil {
		return err
	}
	if opt.Window <= 0 {
		opt.Window = DefaultWindow
	}
	c := &Client{opt: opt, state: st, flights: map[int64]*convFlight{}}
	ctx, cancel := context.WithCancel(ctx)
	netDone := make(chan struct{})
	go func() {
		defer close(netDone)
		c.connectLoop(ctx)
	}()
	c.printf("zcli %s/%s — type 'help'", opt.User, opt.Device)
	err = c.readStdin(ctx)
	// Stop the network side and WAIT for it before returning: otherwise a frame arriving
	// during quit could still be writing the state file after Run returned.
	cancel()
	<-netDone
	c.stopDelivered()
	return err
}

// dialOrder is the order connectLoop tries CS addresses in. As given by default: the demos rely
// on "bob starts on cs-2". With RingPick it is the consistent-hash order of user/device, so each
// device has a stable home CS, adding a CS moves only ~1/N devices, and when a CS dies its
// devices spread over all the others instead of piling onto the next one in the list.
func dialOrder(opt Options) []string {
	if !opt.RingPick || len(opt.Addrs) < 2 {
		return opt.Addrs
	}
	return ring.New(64, opt.Addrs...).Order(opt.User + "/" + opt.Device)
}

// connectLoop keeps a connection alive forever. The backoff resets when a session lasted
// long enough to count as healthy, so one blip doesn't leave you waiting 16s next time.
func (c *Client) connectLoop(ctx context.Context) {
	attempt := 0
	addrs := dialOrder(c.opt)
	for ctx.Err() == nil {
		addr := addrs[attempt%len(addrs)]
		started := time.Now()
		err := c.session(ctx, addr)
		if ctx.Err() != nil {
			return
		}
		if time.Since(started) > 30*time.Second {
			attempt = 0
		}
		wait := Backoff(attempt)
		c.printf("· disconnected from %s (%v); retry in %s", addr, err, wait.Round(100*time.Millisecond))
		attempt++
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

// Backoff returns 1s, 2s, 4s, 8s, 16s, 16s… with "equal jitter": half fixed, half random.
// Without the random half, 50,000 clients dropped by one dead CS would all retry at the same
// instant and knock over the next CS (thundering herd, artifact §3).
func Backoff(attempt int) time.Duration {
	base := time.Second << min(attempt, 4)
	return base/2 + rand.N(base/2)
}

// session runs one connection: dial, HELLO, then the read loop. It returns when the socket
// dies. On connect it asks for INBOX (to discover what changed while away) and restarts every
// conversation's send queue from the saved outbox (safe because of server-side dedupe).
func (c *Client) session(ctx context.Context, addr string) error {
	d := net.Dialer{Timeout: 3 * time.Second}
	var conn net.Conn
	var err error
	if c.opt.TLS != nil {
		conn, err = (&tls.Dialer{NetDialer: &d, Config: c.opt.TLS}).DialContext(ctx, "tcp", addr)
	} else {
		conn, err = d.DialContext(ctx, "tcp", addr)
	}
	if err != nil {
		return err
	}
	defer conn.Close()
	if err := proto.WriteFrame(conn, proto.Hello, proto.HelloMsg{V: proto.ProtocolVersion, User: c.opt.User, Device: c.opt.Device, Token: c.opt.Token}); err != nil {
		return err
	}
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	typ, body, err := proto.ReadFrame(conn)
	if err != nil {
		return err
	}
	if typ != proto.HelloOK {
		return fmt.Errorf("handshake: got %v %s", typ, body)
	}
	var ok proto.HelloOKMsg
	json.Unmarshal(body, &ok)
	c.printf("· connected to %s (%s)", ok.Node, addr)
	c.mu.Lock()
	c.media = ok.Media
	c.mu.Unlock()
	if ok.Media != "" {
		c.keysUp.Do(func() { go c.startCrypto(ok.Media) })
	}

	var w io.Writer = conn
	if c.opt.Lag > 0 {
		lw := newLagWriter(conn, c.opt.Lag)
		defer lw.stop()
		w = lw
	}
	c.setConn(conn, w)
	defer c.setConn(nil, nil)
	c.write(proto.Inbox, struct{}{})
	c.pumpAll()

	stop := make(chan struct{})
	defer close(stop)
	go c.pingLoop(stop)
	go func() {
		select {
		case <-ctx.Done():
			conn.Close() // unblocks the ReadFrame below so session can return on shutdown
		case <-stop:
		}
	}()

	for {
		conn.SetReadDeadline(time.Now().Add(3 * PingEvery))
		typ, body, err := proto.ReadFrame(conn)
		if err != nil {
			return err
		}
		c.onFrame(typ, body)
	}
}

// pingLoop sends PING until stop closes. The PING keeps the NAT mapping alive and refreshes
// our registry TTL on the CS; a missing PONG shows up as the read deadline firing.
func (c *Client) pingLoop(stop <-chan struct{}) {
	t := time.NewTicker(PingEvery)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
			c.write(proto.Ping, struct{}{})
		}
	}
}

// setConn swaps the current socket (nil = offline). A new socket starts with nothing in
// flight: whatever was on the old socket may or may not have arrived, so every queue is sent
// again from its oldest message on the new one (dedupe makes that safe), and the retry
// budgets start fresh.
func (c *Client) setConn(conn net.Conn, w io.Writer) {
	c.mu.Lock()
	c.conn, c.w = conn, w
	c.gen++
	c.mu.Unlock()
	c.resetFlight()
}

// resetFlight forgets everything "in flight": used at start and on every (re)connect.
func (c *Client) resetFlight() {
	c.mu.Lock()
	for _, f := range c.flights {
		f.inflight, f.retries, f.goingBack, f.syncing = nil, 0, false, false
	}
	c.mu.Unlock()
}

// write sends one frame if connected. The mutex makes the frame write atomic with respect to
// the ping goroutine and the stdin goroutine.
//
// Any write error closes the socket (review finding #7). A timed-out write may have sent half
// a frame, and every later frame on that stream would be misread by the server. Closing makes
// the read loop fail, and connectLoop reconnects with a clean stream.
func (c *Client) write(typ proto.Type, v any) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn == nil {
		return errOffline
	}
	c.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
	err := proto.WriteFrame(c.w, typ, v)
	if err != nil {
		c.conn.Close()
	}
	return err
}

// onFrame handles every server → client frame.
func (c *Client) onFrame(typ proto.Type, body []byte) {
	switch typ {
	case proto.Ack:
		var a proto.AckMsg
		json.Unmarshal(body, &a)
		c.printf("✓ sent  conv %d #%d", a.ConvID, a.Seq)
		c.finish(a.ConvID, a.ClientMsgID)
		c.accept(proto.Message{ConvID: a.ConvID, Seq: a.Seq, Sender: c.opt.User, SenderDevice: c.opt.Device}, false)
	case proto.Deliver:
		var m proto.Message
		json.Unmarshal(body, &m)
		c.accept(m, true)
	case proto.Receipt:
		var rc proto.ReceiptMsg
		json.Unmarshal(body, &rc)
		c.printReceipt(rc)
	case proto.SyncResult:
		var r proto.SyncResultMsg
		json.Unmarshal(body, &r)
		c.onSyncResult(r)
	case proto.InboxResult:
		var r proto.InboxResultMsg
		json.Unmarshal(body, &r)
		for _, it := range r.Items {
			c.printf("  inbox conv %d: last #%d, read #%d, unread %d (this device has #%d)",
				it.ConvID, it.LastSeq, it.ReadSeq, it.Unread, c.state.Cursor(it.ConvID))
			if it.LastSeq > c.state.Cursor(it.ConvID) {
				c.noteSeen(it.ConvID, it.LastSeq)
				c.requestSync(it.ConvID)
			}
		}
	case proto.Error:
		var e proto.ErrorMsg
		json.Unmarshal(body, &e)
		c.printf("! error %s %s %s", e.Code, e.Ref, e.Message)
		if e.Ref == "" {
			if e.ConvID > 0 {
				c.onSyncFailed(e)
			}
			return
		}
		if e.Code == proto.CodeRetry || e.Code == proto.CodeOutOfOrder || e.Code == proto.CodeRateLimited {
			c.onSendFailed(e)
			return
		}
		// forbidden / bad_request will never succeed. Drop the message so it doesn't block
		// every later message in its conversation (head-of-line blocking forever).
		if m, ok := c.state.Find(e.Ref); ok {
			c.printf("· dropped %s: server refused it (%s)", e.Ref[:8], e.Code)
			c.finish(m.ConvID, e.Ref)
		}
	}
}

// MaxSendRetries is how many fast go-back rounds (with growing backoff) a conversation gets
// without progress. After that it keeps retrying every slowRetry: giving up for good would
// freeze the conversation on a healthy socket that never reconnects (review 2, finding #3).
const MaxSendRetries = 5

// retryBackoff and slowRetry are variables only so tests can shrink them.
var (
	retryBackoff = Backoff
	slowRetry    = 30 * time.Second
)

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
func (c *Client) onSendFailed(e proto.ErrorMsg) {
	m, ok := c.state.Find(e.Ref)
	if !ok {
		return
	}
	conv := m.ConvID
	if e.Code == proto.CodeOutOfOrder {
		if head, _ := c.state.Head(conv); head.ClientMsgID == e.Ref && head.DevSeq != e.Expect {
			c.printf("· conv %d: server expects dev_seq %d, renumbering queue (was %d)", conv, e.Expect, head.DevSeq)
			c.state.Renumber(conv, e.Expect)
			c.state.SaveLazy()
		}
	}
	c.goBack(conv, time.Duration(e.RetryAfterMs)*time.Millisecond)
}

// goBack schedules one resend-from-the-oldest for conv, after at least minWait (the server's
// retry_after_ms for rate_limited, ZL-M6). Debounced: a window of 8 refused messages produces 8
// errors but only one go-back.
//
// The timer remembers the connection generation it was scheduled on. If the socket was replaced
// meanwhile, the new connection already resent everything (setConn resets the window), so the
// old timer does nothing instead of clobbering the new connection's state (finding #4).
func (c *Client) goBack(conv int64, minWait time.Duration) {
	c.mu.Lock()
	if c.flight(conv).goingBack {
		c.mu.Unlock()
		return
	}
	n := c.flight(conv).retries + 1
	c.flight(conv).retries = n
	gen := c.gen
	c.flight(conv).goingBack = true
	c.mu.Unlock()
	wait := slowRetry
	if n <= MaxSendRetries {
		wait = retryBackoff(n - 1)
		if minWait > 0 {
			wait = minWait // the server said exactly when there will be room; no need to guess
		}
		c.printf("· conv %d: resending from the oldest unACKed message in %s (round %d/%d)", conv, wait.Round(100*time.Millisecond), n, MaxSendRetries)
	} else {
		c.printf("· conv %d: still failing after %d rounds; retrying every %s", conv, MaxSendRetries, slowRetry)
	}
	time.AfterFunc(wait, func() {
		c.mu.Lock()
		if c.gen != gen {
			c.mu.Unlock()
			return
		}
		c.flight(conv).goingBack = false
		c.flight(conv).inflight = nil
		c.mu.Unlock()
		c.pump(conv)
	})
}

// finish removes a message from the outbox (ACKed or refused for good), saves, and lets the
// window slide: the next queued message of that conversation may go.
func (c *Client) finish(conv int64, id string) {
	if c.state.Ack(id) {
		c.state.SaveLazy() // losing an ACK removal costs one resend, which dedupe answers
	}
	c.mu.Lock()
	c.flight(conv).inflight = remove(c.flight(conv).inflight, id)
	c.flight(conv).retries = 0
	b := c.flight(conv).burst
	c.mu.Unlock()
	if _, more := c.state.Head(conv); b != nil && !more {
		c.mu.Lock()
		c.flight(conv).burst = nil
		c.mu.Unlock()
		c.printf("⏱ burst of %d in conv %d: all ACKed in %s (window %d, lag %s)",
			b.n, conv, time.Since(b.start).Round(time.Millisecond), c.opt.Window, c.opt.Lag)
	}
	c.pump(conv)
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
func (c *Client) pump(conv int64) {
	pending := c.state.Pending(conv)
	c.mu.Lock()
	if c.conn == nil || c.flight(conv).goingBack {
		c.mu.Unlock()
		return
	}
	sent := map[string]bool{}
	for _, id := range c.flight(conv).inflight {
		sent[id] = true
	}
	var toSend []proto.SendMsg
	for _, m := range pending {
		if len(c.flight(conv).inflight) >= c.opt.Window {
			break
		}
		if sent[m.ClientMsgID] {
			continue
		}
		c.flight(conv).inflight = append(c.flight(conv).inflight, m.ClientMsgID)
		toSend = append(toSend, m)
	}
	c.mu.Unlock()
	for _, m := range toSend {
		if c.write(proto.Send, m) != nil {
			return // socket is gone; setConn(nil) resets the window, reconnect resends
		}
	}
}

// pumpAll starts every conversation's queue, e.g. after (re)connecting or at startup with a
// persisted outbox.
func (c *Client) pumpAll() {
	convs := c.state.PendingConvs()
	if len(convs) > 0 {
		c.printf("· sending %d pending conversation queue(s) from the saved outbox", len(convs))
	}
	for _, conv := range convs {
		c.pump(conv)
	}
}

// DeliveredEvery bounds DELIVERED to one frame per conversation per interval (spec decision
// 12). A variable so tests can shrink it.
var DeliveredEvery = 500 * time.Millisecond

// scheduleDelivered tells the server, once the current burst settles, how far this device has
// stored conv. The first new message arms a timer; later ones ride on it; the frame carries the
// cursor at fire time. Offline is fine: the next message after reconnecting arms it again.
func (c *Client) scheduleDelivered(conv int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.flight(conv).delivering != nil {
		return
	}
	c.flight(conv).delivering = time.AfterFunc(DeliveredEvery, func() {
		c.mu.Lock()
		c.flight(conv).delivering = nil
		c.mu.Unlock()
		c.write(proto.Delivered, proto.DeliveredMsg{ConvID: conv, UpToSeq: c.state.Cursor(conv)})
	})
}

// stopDelivered cancels armed timers. Timer.Stop doesn't wait for a callback that already
// fired, so one DELIVERED write can still race Run's return; it finds the connection cleared
// and returns errOffline, which is harmless.
func (c *Client) stopDelivered() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, f := range c.flights {
		if f.delivering != nil {
			f.delivering.Stop()
			f.delivering = nil
		}
	}
}

// render prints one message line. A recall event names what it withdrew; a recalled original
// (seen in a SYNC after the fact) shows a placeholder, never its old text.
func render(m proto.Message) string {
	head := fmt.Sprintf("[conv %d #%d] %s@%s: ", m.ConvID, m.Seq, m.Sender, m.SenderDevice)
	switch {
	case m.Kind == proto.KindRecall:
		return head + fmt.Sprintf("↩ recalled #%d", m.RefSeq)
	case m.Recalled:
		return head + "(message recalled)"
	}
	return head + m.Body + describe(m.Attachment)
}

// burst is a running `burst <conv> <n>` measurement.
type burst struct {
	start time.Time
	n     int
}

// accept runs one message through the cursor rules. On a Gap it asks SYNC from the cursor,
// which returns the missing range AND this message again; Duplicate then drops the copy.
// show=false is used for our own ACK: we already printed "sent", only the cursor matters.
func (c *Client) accept(m proto.Message, show bool) {
	c.noteSeen(m.ConvID, m.Seq)
	switch c.state.Apply(m.ConvID, m.Seq) {
	case Next:
		if show && len(m.Sealed) > 0 {
			m.Body, m.Attachment = c.openSealed(m), nil // decrypted once, when it is next in order
		} else if show {
			m.Body = c.flagPlaintext(m)
		}
		if show {
			c.printf("%s", render(m))
			c.scheduleDelivered(m.ConvID)
		}
		c.state.SaveLazy() // a lost cursor only means a re-SYNC
	case Gap:
		if c.requestSync(m.ConvID) {
			c.printf("· gap in conv %d: have #%d, got #%d → SYNC", m.ConvID, c.state.Cursor(m.ConvID), m.Seq)
		}
	case Duplicate:
	}
}

// noteSeen remembers the highest seq we know exists in conv (from a DELIVER, an ACK, or the
// inbox), so after a SYNC page we can tell whether we're caught up.
func (c *Client) noteSeen(conv, seq int64) {
	c.mu.Lock()
	c.flight(conv).maxSeen = max(c.flight(conv).maxSeen, seq)
	c.mu.Unlock()
}

// requestSync sends SYNC(from = cursor) unless one is already outstanding for conv, and
// reports whether it sent one. One-in-flight is what stops a storm: 50 DELIVERs arriving
// during a gap would otherwise trigger 50 identical SYNCs, each answer re-triggering more.
// The gaps aren't lost: onSyncResult checks maxSeen and asks again if still behind.
func (c *Client) requestSync(conv int64) bool {
	c.mu.Lock()
	if c.flight(conv).syncing {
		c.mu.Unlock()
		return false
	}
	c.flight(conv).syncing = true
	c.mu.Unlock()
	if c.write(proto.Sync, proto.SyncMsg{ConvID: conv, FromSeq: c.state.Cursor(conv)}) != nil {
		c.mu.Lock()
		c.flight(conv).syncing = false
		c.mu.Unlock()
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
func (c *Client) onSyncResult(r proto.SyncResultMsg) {
	c.mu.Lock()
	c.flight(r.ConvID).syncing = false
	c.mu.Unlock()
	before := c.state.Cursor(r.ConvID)
	if len(r.Messages) > 0 && r.FromSeq == before && r.Messages[0].Seq > before+1 {
		c.printf("! conv %d: the Log has no #%d..#%d; skipping the hole", r.ConvID, before+1, r.Messages[0].Seq-1)
		c.state.SkipTo(r.ConvID, r.Messages[0].Seq-1)
	}
	for _, m := range r.Messages {
		c.accept(m, true)
	}
	for _, rc := range r.Receipts {
		c.printReceipt(rc)
	}
	after := c.state.Cursor(r.ConvID)
	c.mu.Lock()
	behind := c.flight(r.ConvID).maxSeen > after
	c.mu.Unlock()
	if (r.More && after > before) || len(r.Messages) == proto.SyncPageSize || (behind && after > before) {
		c.requestSync(r.ConvID)
	}
}

// onSyncFailed handles an ERROR for a SYNC (ZL-M6, audit C1). The SYNC of that conversation is
// no longer outstanding, so its flag is cleared; before this fix the flag stayed set after one
// failed SYNC on a healthy socket, every later gap was silently ignored, and the conversation
// froze until a reconnect. A "retry" asks again after a backoff; anything else (forbidden) is
// final, and the next gap or INBOX will try again if it ever becomes possible.
func (c *Client) onSyncFailed(e proto.ErrorMsg) {
	c.mu.Lock()
	c.flight(e.ConvID).syncing = false
	gen := c.gen
	c.mu.Unlock()
	if e.Code != proto.CodeRetry {
		return
	}
	time.AfterFunc(retryBackoff(0), func() {
		c.mu.Lock()
		stale := c.gen != gen
		c.mu.Unlock()
		if !stale {
			c.requestSync(e.ConvID)
		}
	})
}

// printReceipt shows one receipt, live (RECEIPT) or from a SYNC snapshot, in one format.
func (c *Client) printReceipt(rc proto.ReceiptMsg) {
	c.printf("✓✓ conv %d: %s has #%d, read #%d", rc.ConvID, rc.User, rc.DeliveredSeq, rc.ReadSeq)
}

// newSend starts a SEND for conv with a fresh client_msg_id: the idempotency key is minted once,
// here, and reused by every retry of this message.
func newSend(conv int64) proto.SendMsg {
	return proto.SendMsg{ConvID: conv, ClientMsgID: uuid.NewString()}
}

// readStdin parses commands until quit or EOF.
func (c *Client) readStdin(ctx context.Context) error {
	sc := bufio.NewScanner(c.opt.In)
	for sc.Scan() {
		if ctx.Err() != nil {
			return nil
		}
		fields := strings.Fields(sc.Text())
		if len(fields) == 0 {
			continue
		}
		if fields[0] == "quit" {
			return nil
		}
		c.command(fields)
	}
	return sc.Err()
}

// command executes one parsed line.
func (c *Client) command(f []string) {
	conv := func() (int64, bool) {
		if len(f) < 2 {
			return 0, false
		}
		n, err := strconv.ParseInt(f[1], 10, 64)
		return n, err == nil
	}
	switch f[0] {
	case "send":
		id, ok := conv()
		if !ok || len(f) < 3 {
			c.printf("usage: send <conv> <text>")
			return
		}
		c.sendText(id, strings.Join(f[2:], " "))
	case "resend":
		c.mu.Lock()
		last := c.last
		c.mu.Unlock()
		if last == nil {
			c.printf("nothing sent yet")
			return
		}
		c.printf("· resending %s with the SAME client_msg_id", last.ClientMsgID[:8])
		c.write(proto.Send, *last)
	case "read":
		if id, ok := conv(); ok {
			c.write(proto.Read, proto.ReadMsg{ConvID: id, UpToSeq: c.state.Cursor(id)})
			c.printf("· marked conv %d read up to #%d", id, c.state.Cursor(id))
		}
	case "sync":
		if id, ok := conv(); ok {
			c.requestSync(id)
		}
	case "inbox":
		c.write(proto.Inbox, struct{}{})
	case "burst":
		id, ok := conv()
		n := 0
		if len(f) == 3 {
			n, _ = strconv.Atoi(f[2])
		}
		if !ok || n <= 0 {
			c.printf("usage: burst <conv> <n>")
			return
		}
		c.mu.Lock()
		c.flight(id).burst = &burst{start: time.Now(), n: n}
		c.mu.Unlock()
		msgs := make([]proto.SendMsg, 0, n)
		for i := range n {
			m := newSend(id)
			m.Body = fmt.Sprintf("burst %d/%d", i+1, n)
			if !c.sealIfE2EE(&m, sealedContent{Text: m.Body}) {
				continue
			}
			msgs = append(msgs, m)
		}
		c.sendBatch(id, msgs)
	case "file":
		id, ok := conv()
		if !ok || len(f) < 3 {
			c.printf("usage: file <conv> <path> [caption]")
			return
		}
		go c.sendFile(id, f[2], strings.Join(f[3:], " "))
	case "recall":
		id, ok := conv()
		var ref int64
		if len(f) == 3 {
			ref, _ = strconv.ParseInt(f[2], 10, 64)
		}
		if !ok || ref <= 0 {
			c.printf("usage: recall <conv> <seq>")
			return
		}
		m := newSend(id)
		m.Kind, m.RefSeq = proto.KindRecall, ref
		c.send(m)
	case "e2ee", "verify":
		c.e2eeCommand(f)
	default:
		c.printf("commands: send <conv> <text> | file <conv> <path> [caption] | burst <conv> <n> | recall <conv> <seq> | resend | read <conv> | sync <conv> | inbox | e2ee <conv> | verify <user> [ok] | quit")
	}
}

// send is the offline-first rule (artifact §8): the message goes into the outbox and the
// outbox is SAVED before anything touches the network. From then on the message survives a
// dead socket, a failover and a quit; the network is only how it eventually gets delivered.
func (c *Client) send(m proto.SendMsg) {
	m = c.state.Enqueue(m)
	if err := c.state.Save(); err != nil {
		c.printf("! could not save outbox: %v", err)
	}
	c.mu.Lock()
	c.last = &m
	offline := c.conn == nil
	c.mu.Unlock()
	if offline {
		c.printf("· offline: message saved in the outbox, will send on reconnect")
		return
	}
	c.pump(m.ConvID)
}

// sendBatch is send for many messages of one conversation with ONE durable save: group commit,
// the trick a database's WAL uses (handbook ch05) so durability doesn't cost one fsync per message.
// Every message is in the outbox file, fsynced, before the first one is written to the socket.
func (c *Client) sendBatch(conv int64, msgs []proto.SendMsg) {
	if len(msgs) == 0 {
		return
	}
	for i := range msgs {
		msgs[i] = c.state.Enqueue(msgs[i])
	}
	if err := c.state.Save(); err != nil {
		c.printf("! could not save outbox: %v", err)
	}
	c.mu.Lock()
	c.last = &msgs[len(msgs)-1]
	offline := c.conn == nil
	c.mu.Unlock()
	if offline {
		c.printf("· offline: %d messages saved in the outbox, will send on reconnect", len(msgs))
		return
	}
	c.pump(conv)
}

// sendFile uploads over HTTP first, then sends a normal SEND that only REFERENCES the file. It
// runs in its own goroutine so typing isn't blocked by a 200 MiB upload. If the upload fails,
// running the same command again resumes it (see Upload).
func (c *Client) sendFile(conv int64, path, caption string) {
	c.mu.Lock()
	base := c.media
	c.mu.Unlock()
	if base == "" {
		c.printf("! no media service yet (offline, or the CS didn't announce one)")
		return
	}
	if cr := c.cryptoOrNil(); cr != nil {
		if on, err := cr.IsE2EE(context.Background(), conv); err == nil && on {
			c.printf("· encrypting and uploading %s …", filepath.Base(path))
			c.sendSealedFile(cr, base, conv, path, caption)
			return
		}
	}
	c.printf("· uploading %s …", filepath.Base(path))
	att, err := UploadWithToken(context.Background(), base, c.opt.User, c.opt.Device, c.opt.Token, path)
	if err != nil {
		c.printf("! upload failed (run the same command again to resume): %v", err)
		return
	}
	m := newSend(conv)
	m.Body, m.Attachment = caption, &att
	c.send(m)
}

// describe renders an attachment as a suffix on a printed message, with the id you need to
// download it (curl -H 'X-Chat-User: …' -H 'X-Chat-Device: …' <media>/media/<id>).
func describe(a *proto.Attachment) string {
	if a == nil {
		return ""
	}
	return fmt.Sprintf(" 📎 %s (%d bytes, %s) media_id=%s", a.Name, a.Size, a.Mime, a.MediaID)
}

// printf writes one line to the output under a lock so lines from the network goroutine and
// the stdin goroutine never interleave.
func (c *Client) printf(format string, args ...any) {
	c.outMu.Lock()
	defer c.outMu.Unlock()
	fmt.Fprintf(c.opt.Out, format+"\n", args...)
}
