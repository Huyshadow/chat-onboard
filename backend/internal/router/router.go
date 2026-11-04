// Package router is the core's HTTP face (artifact §2 node "Message Router", edges ④ ⑤ ⑭).
// The CS calls it for every request a client makes; it never holds a socket.
//
// For SEND it does three things, in this order:
//
//  1. authorize: is the sender a member of the conversation?
//  2. route: who owns this conversation's partition? If it's me, sequence locally. If it's
//     another core, forward the request there. If nobody, try to take the partition.
//  3. after the commit, answer the CS with an ACK and start fan-out in the background.
//
// The Router is stateless (all state is in Postgres, Redis, or the Sequencer it wraps), so
// any core can receive any request: the CS just round-robins.
package router

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/huydang/backend/internal/auth"
	"github.com/huydang/backend/internal/breaker"
	"github.com/huydang/backend/internal/fanout"
	"github.com/huydang/backend/internal/httpx"
	"github.com/huydang/backend/internal/inbox"
	"github.com/huydang/backend/internal/metrics"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/sequencer"
	"github.com/huydang/backend/internal/store"
	"github.com/huydang/backend/internal/trace"
)

// Headers the CS sets after it authenticated the socket (defined in proto since ZL-M6). The core
// trusts them because only the CS can reach the core: every port binds loopback (ZL-M6), and in
// real life a private network plus mTLS. A client talks HTTP to the core only for /media.
const (
	HeaderUser      = proto.HeaderUser
	HeaderDevice    = proto.HeaderDevice
	HeaderForwarded = proto.HeaderForwarded
)

// maxBody caps a message body. Not about storage: it bounds how much one SEND costs every
// recipient's socket.
const maxBody = 4000

// maxSealed caps an E2EE message's ciphertext (ZL-M7): a padded 4000-byte body plus the sender
// key header, signature and AEAD tag fits with room to spare.
const maxSealed = 8 << 10

// maxFileName caps an attachment's display name. It is shown to every receiver and ends up in
// a Content-Disposition header, so it must stay short.
const maxFileName = 255

// maxClientID caps client_msg_id and inc (ZL-M6, audit S5). Both are indexed: a value past
// Postgres' btree row limit, or one holding NUL, used to fail inside the INSERT and come back as
// 500 "retry", so the client resent a message that could never commit. A UUID is 36 bytes;
// DeskFlow caps its ids at 64 too.
const maxClientID = 64

// validID accepts a client_msg_id or inc of at most maxClientID bytes with no NUL.
func validID(s string) bool {
	return len(s) <= maxClientID && !strings.ContainsRune(s, 0)
}

// ValidFileName accepts a display name of at most maxFileName bytes with no NUL. Postgres can't
// store U+0000 in text or jsonb, and that failure used to surface as a 500 "retry", so the
// client resent the message forever (review 3, #2). Empty is allowed: it means "use the
// upload's own name".
func ValidFileName(s string) bool {
	return len(s) <= maxFileName && !strings.ContainsRune(s, 0)
}

// Waker is the kafka-mode hook: "partition p has a new outbox row". bus.Pumps implements it.
type Waker interface {
	Wake(p int)
}

// Config holds the core's dependencies. Node and Addr identify this core to other cores.
type Config struct {
	Node   string
	Addr   string
	Store  *store.Store
	Seq    *sequencer.Sequencer
	Leases *sequencer.Leases
	Fanout *fanout.Fanout
	Inbox  *inbox.Inbox

	// DoneOutbox accepts successful fast-path completions; nil uses an immediate store delete.
	DoneOutbox func(context.Context, int64, int64) error

	// SkipFanout is a chaos switch (zalo core --chaos-skip-fanout): commit and ACK as usual,
	// but never run the fast-path fan-out, exactly like a core that crashed right after its
	// ACK. Only the outbox sweeper can deliver those messages. Never set in normal runs.
	SkipFanout bool

	// Bus is set in kafka mode (ZL-M5): after a commit the Router only wakes the local pump of
	// the message's partition; the pump publishes the outbox row and the zalo-delivery consumer
	// fans it out. nil = direct mode (fast-path fan-out + sweeper, ZL-M2..M4).
	Bus Waker

	// Members answers authorize. nil means Store, which asks Postgres every time; main passes the
	// membership cache (internal/members, ZL-M6 WP8).
	Members MemberChecker

	// MaxFanouts bounds the background fan-outs running at once (ZL-M6, audit P5). 0 means
	// DefaultMaxFanouts.
	MaxFanouts int

	// MaxReceipts bounds the receipt notifications running at once, in their own bulkhead so
	// best-effort receipts can never take the slots (or the Postgres connections) that
	// messages need. 0 means DefaultMaxReceipts.
	MaxReceipts int

	// Replica (ZL-M8) is a read replica SYNC pages come from, with a read-your-writes check
	// (syncRange). nil = every read goes to the primary, as before.
	Replica *store.Store

	// AuthSecret (ZL-M7 A9) makes the core refuse any call whose identity headers the CS (or a
	// forwarding core) did not sign with it. nil keeps the trusting demo: anyone who reaches the
	// port can claim any user.
	AuthSecret []byte
}

// MemberChecker is what authorize needs. *store.Store and *members.Cache both implement it.
type MemberChecker interface {
	IsMember(ctx context.Context, convID int64, user string) (bool, error)
}

// forwardTimeout bounds a forward to the owner core. It is shorter than the CS's 5s call
// timeout so that, against a hung owner, this core's breaker sees the failure before the CS
// abandons the whole request (ZL-M6 review).
const forwardTimeout = 3 * time.Second

// DefaultMaxFanouts is the bulkhead size: enough for bursts, small enough that a slow Redis
// can't pile up tens of thousands of goroutines each holding a message for 10s.
const DefaultMaxFanouts = 256

// DefaultMaxReceipts is the receipt bulkhead. Found by `zalo sim`: in a 200-member group one
// message brings back ~320 DELIVERED/READ, and sharing fan-out's 256 slots let them take every
// pool connection. Most jobs are now only a Redis publish (senderCache answers the lookup), so
// the bulkhead can be wide; the Postgres side is capped separately by maxSenderLoads.
const DefaultMaxReceipts = 64

// maxSenderLoads is the most Postgres connections receipt lookups may hold at once: the rest of
// the pool stays for SENDs and SYNCs whatever the receipt traffic.
const maxSenderLoads = 4

// Router serves the core HTTP API.
type Router struct {
	cfg      Config
	client   *http.Client
	breakers *breaker.Set  // one per owner core address (ZL-M6 WP5)
	slots    chan struct{} // the fan-out bulkhead: one token per running background fan-out
	receipts chan struct{} // the receipt bulkhead, apart so receipts never starve messages
	senders  *senderCache  // "who sent (lo, hi]", loaded once per range for every reader

	mu     sync.Mutex // guards closed and bg.Add against Wait
	closed bool
	bg     sync.WaitGroup

	modes e2eeModes // ZL-M7: which conversations are end-to-end encrypted
}

// New builds a Router. The HTTP client is for forwarding to the owner core; its short
// timeout keeps one dead peer from tying up requests (the CS will retry another core). It runs
// on the process-wide transport, so forwards reuse connections (ZL-M6).
func New(cfg Config) *Router {
	if cfg.MaxFanouts <= 0 {
		cfg.MaxFanouts = DefaultMaxFanouts
	}
	if cfg.MaxReceipts <= 0 {
		cfg.MaxReceipts = DefaultMaxReceipts
	}
	if cfg.DoneOutbox == nil {
		cfg.DoneOutbox = cfg.Store.DoneOutbox
	}
	if cfg.Members == nil {
		cfg.Members = cfg.Store
	}
	return &Router{cfg: cfg, client: httpx.NewClient(forwardTimeout), slots: make(chan struct{}, cfg.MaxFanouts),
		receipts: make(chan struct{}, cfg.MaxReceipts), senders: newSenderCache(),
		breakers: breaker.NewSet(breaker.DefaultThreshold, breaker.DefaultCooldown, time.Now),
		modes:    e2eeModes{on: map[int64]bool{}, off: map[int64]time.Time{}}}
}

// Handler exposes the four endpoints. All are POST with a JSON body, mirroring the frame
// types one to one, so CS code is a thin translator.
func (rt *Router) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /send", rt.handleSend)
	mux.HandleFunc("POST /read", rt.handleRead)
	mux.HandleFunc("POST /delivered", rt.handleDelivered)
	mux.HandleFunc("POST /sync", rt.handleSync)
	mux.HandleFunc("POST /inbox", rt.handleInbox)
	if rt.cfg.AuthSecret == nil {
		return withTrace(mux)
	}
	return withTrace(rt.requireSigned(mux))
}

// withTrace puts the caller's traceparent (or a new one) in the request context (ZL-M7 A19).
func withTrace(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(w, r.WithContext(trace.With(r.Context(), trace.Child(r.Header.Get(trace.Header)))))
	})
}

// requireSigned wraps the chat API (ZL-M7 A9): a call whose identity headers lack a valid,
// fresh CS signature is refused before any handler reads them. The answer is 401 with the
// existing code "forbidden" (no new code may reach a v1 socket through the CS).
func (rt *Router) requireSigned(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := auth.VerifyRequest(rt.cfg.AuthSecret, r, time.Now()); err != nil {
			slog.Warn("refused unsigned core call", "path", r.URL.Path, "err", err)
			writeErr(w, http.StatusUnauthorized, proto.CodeForbidden, "")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// Wait blocks until background fan-outs finish, so a graceful shutdown doesn't cut a
// delivery halfway (it would be recovered by SYNC anyway, but clean is nicer). After Wait no new
// background job starts: a handler that outlived the HTTP drain timeout can no longer call
// bg.Add while bg.Wait runs, which sync.WaitGroup forbids (ZL-M6, audit shutdown (b)).
func (rt *Router) Wait() {
	rt.mu.Lock()
	rt.closed = true
	rt.mu.Unlock()
	rt.bg.Wait()
}

// background runs job on a context detached from the request (10s budget), inside the
// bulkhead (ZL-M6, audit P5). It returns false, without running job, when every slot is taken
// or the Router is shutting down; the caller then falls back to its durable path. Before the
// bulkhead each ACK started a goroutine unconditionally, so a slow Redis turned 10,000 sends
// into 10,000 goroutines waiting on it.
func (rt *Router) background(job func(ctx context.Context)) bool {
	return rt.runIn(rt.slots, job)
}

// receiptJob is background for receipt notifications, in the receipt bulkhead.
func (rt *Router) receiptJob(job func(ctx context.Context)) bool {
	return rt.runIn(rt.receipts, job)
}

// runIn starts job if slots has room; both bulkheads share the shutdown wait.
func (rt *Router) runIn(slots chan struct{}, job func(ctx context.Context)) bool {
	select {
	case slots <- struct{}{}:
	default:
		return false
	}
	rt.mu.Lock()
	if rt.closed {
		rt.mu.Unlock()
		<-slots
		return false
	}
	rt.bg.Add(1)
	rt.mu.Unlock()
	go func() {
		defer rt.bg.Done()
		defer func() { <-slots }()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		job(ctx)
	}()
	return true
}

// errRetry marks failures where the client should simply resend: nothing harmful happened,
// and dedupe makes the resend safe. It maps to HTTP 503 + code "retry".
var errRetry = errors.New("retry")

// errBadRequest marks a request that will never succeed as sent (HTTP 400).
var errBadRequest = errors.New("bad request")

// identity reads the authenticated user/device the CS attached. Missing headers mean a
// caller other than our CS, so refuse.
func identity(r *http.Request) (user, device string, ok bool) {
	user, device = r.Header.Get(HeaderUser), r.Header.Get(HeaderDevice)
	return user, device, user != "" && device != ""
}

// validSend reports whether a SEND is well-formed before any lookup. A recall carries only its
// target: text or a file on a recall would be content that nothing could ever recall.
func validSend(in proto.SendMsg) bool {
	if in.ConvID <= 0 || in.ClientMsgID == "" || !validID(in.ClientMsgID) || !validID(in.Inc) ||
		len(in.Body) > maxBody || strings.ContainsRune(in.Body, 0) {
		return false
	}
	switch in.Kind {
	case "":
		return in.RefSeq == 0 && (in.Body != "" || in.Attachment != nil || len(in.Sealed) > 0) &&
			(in.Body == "" || len(in.Sealed) == 0) && len(in.Sealed) <= maxSealed &&
			(in.Attachment == nil || ValidFileName(in.Attachment.Name))
	case proto.KindRecall:
		return in.RefSeq > 0 && in.Body == "" && in.Attachment == nil && len(in.Sealed) == 0
	}
	return false
}

// handleSend implements SEND → ACK. Every answer is counted by result (metrics "sends").
func (rt *Router) handleSend(w http.ResponseWriter, r *http.Request) {
	rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
	start := time.Now()
	defer func() {
		metrics.Sends.Add(sendResult(rec.status), 1)
		metrics.SendLatency.Observe(time.Since(start))
	}()
	w = rec
	user, device, ok := identity(r)
	var in proto.SendMsg
	if !ok || httpx.DecodeBody(r, &in) != nil || !validSend(in) {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, in.ClientMsgID)
		return
	}
	if !rt.authorize(w, r.Context(), in.ConvID, user, in.ClientMsgID) {
		return
	}
	if !rt.modeAllows(w, r.Context(), in) {
		return
	}
	// The attachment is checked and rewritten HERE, on whichever core received the SEND, and
	// again on the owner if we forward. What gets stored is the server's version (ZL-M3).
	if in.Attachment != nil {
		att, err := rt.cfg.Store.AttachmentFor(r.Context(), user, *in.Attachment)
		if errors.Is(err, store.ErrMediaUnusable) {
			writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, in.ClientMsgID)
			return
		}
		if err != nil {
			writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, in.ClientMsgID)
			return
		}
		in.Attachment = &att
	}
	ack, err := rt.sequence(r, user, device, in)
	if err != nil {
		status, e := statusFor(err, in.ClientMsgID)
		if status == http.StatusInternalServerError {
			slog.Error("send failed", "conv", in.ConvID, "err", err)
		}
		httpx.WriteErr(w, status, e)
		return
	}
	writeJSON(w, http.StatusOK, ack)
}

// statusFor maps a SEND failure to its HTTP status and ERROR body: the one table of the core's
// answer contract (ZL-M6, audit Q1; it used to be a ladder of five ifs). forward reads answers
// back with errorFromOwner, its exact inverse, and TestStatusForRoundTrip pins the pair:
//
//	out of order (expect N)  409 out_of_order + expect   final verdict, client renumbers/goes back
//	not allowed (recall)     409 not_allowed             final, client drops the message
//	bad request              400 bad_request             final, client drops the message
//	retry                    503 retry                   resend, dedupe makes it safe
//	anything else            500 retry                   logged; resend
func statusFor(err error, ref string) (int, proto.ErrorMsg) {
	var ooo *store.OutOfOrderError
	switch {
	case errors.As(err, &ooo):
		return http.StatusConflict, proto.ErrorMsg{Code: proto.CodeOutOfOrder, Ref: ref, Expect: ooo.Expect}
	case errors.Is(err, store.ErrNotAllowed):
		return http.StatusConflict, proto.ErrorMsg{Code: proto.CodeNotAllowed, Ref: ref}
	case errors.Is(err, errBadRequest):
		return http.StatusBadRequest, proto.ErrorMsg{Code: proto.CodeBadRequest, Ref: ref}
	case errors.Is(err, errRetry):
		return http.StatusServiceUnavailable, proto.ErrorMsg{Code: proto.CodeRetry, Ref: ref}
	}
	return http.StatusInternalServerError, proto.ErrorMsg{Code: proto.CodeRetry, Ref: ref}
}

// errorFromOwner turns the owner core's non-200 answer to a forwarded SEND back into the error
// statusFor made it from. The owner's verdict is final and must reach the client unchanged:
// turning "out of order, expect 7" into a generic retry would leave it resending blindly.
func errorFromOwner(status int, e proto.ErrorMsg) error {
	switch {
	case status == http.StatusConflict && e.Code == proto.CodeOutOfOrder:
		return &store.OutOfOrderError{Expect: e.Expect}
	case status == http.StatusConflict && e.Code == proto.CodeNotAllowed:
		return store.ErrNotAllowed
	case status == http.StatusConflict || status == http.StatusBadRequest:
		return errBadRequest
	}
	return errRetry
}

// statusRecorder remembers the status a handler wrote, so handleSend can count its result in one
// place instead of at each of its ten exits.
type statusRecorder struct {
	http.ResponseWriter
	status int
}

// WriteHeader records the status and passes it on.
func (s *statusRecorder) WriteHeader(code int) {
	s.status = code
	s.ResponseWriter.WriteHeader(code)
}

// sendResult names a SEND answer for the "sends" counter: the RED metrics' rate and errors.
func sendResult(status int) string {
	switch status {
	case http.StatusOK:
		return "ok"
	case http.StatusBadRequest:
		return proto.CodeBadRequest
	case http.StatusForbidden:
		return proto.CodeForbidden
	case http.StatusConflict:
		return "conflict" // out_of_order or not_allowed: the client's state, not a server fault
	}
	return proto.CodeRetry
}

// sequence finds the partition owner and gets the message committed there (edge ⑤).
// Returns the ACK, possibly from another core if we forwarded.
func (rt *Router) sequence(r *http.Request, user, device string, in proto.SendMsg) (proto.AckMsg, error) {
	ctx := r.Context()
	p := sequencer.PartitionOf(in.ConvID)
	epoch, mine := rt.cfg.Leases.Epoch(p)
	if !mine {
		owner, found, err := rt.cfg.Leases.Owner(ctx, p)
		switch {
		case err != nil:
			return proto.AckMsg{}, err
		case found && owner.Node != rt.cfg.Node:
			// A forwarded request that lands on a non-owner means ownership moved mid-flight.
			// Forwarding again could ping-pong between cores; give up and let the client retry.
			if r.Header.Get(HeaderForwarded) != "" {
				return proto.AckMsg{}, errRetry
			}
			return rt.forward(ctx, owner, user, device, in)
		case found:
			// Redis says we own it but we don't think so: we just lost it. Don't guess.
			return proto.AckMsg{}, errRetry
		}
		epoch, mine, err = rt.cfg.Leases.TryAcquireWithinShare(ctx, p)
		if err != nil || !mine {
			return proto.AckMsg{}, errRetry
		}
	}

	msg, _, err := rt.cfg.Seq.Append(ctx, epoch, store.NewMessage{
		ConvID: in.ConvID, SenderUser: user, SenderDevice: device,
		ClientMsgID: in.ClientMsgID, Body: in.Body, DevSeq: in.DevSeq, Inc: in.Inc,
		Attachment: in.Attachment,
		Kind:       in.Kind, RefSeq: in.RefSeq, Sealed: in.Sealed,
	})
	if errors.Is(err, store.ErrFenced) {
		seen, perr := rt.cfg.Store.PartitionEpoch(ctx, p)
		if perr == nil {
			perr = rt.cfg.Leases.Fenced(ctx, p, epoch, seen)
		}
		slog.Warn("fenced", "partition", p, "epoch", epoch, "pg_epoch", seen, "heal_err", perr)
		return proto.AckMsg{}, errRetry
	}
	if errors.Is(err, store.ErrIDReused) {
		return proto.AckMsg{}, errBadRequest
	}
	if err != nil {
		return proto.AckMsg{}, err
	}
	slog.Debug("appended", "trace", trace.ID(trace.From(ctx)), "conv", msg.ConvID, "seq", msg.Seq)
	rt.deliver(ctx, p, msg)
	return proto.AckMsg{ClientMsgID: in.ClientMsgID, ServerMsgID: msg.ServerMsgID,
		ConvID: msg.ConvID, Seq: msg.Seq, TS: msg.TS}, nil
}

// deliver starts delivery of a committed message. Direct mode fans out now, even for a
// duplicate: if the first attempt committed but its fan-out never ran (core crashed right
// after COMMIT), this retry is the only thing that will bump the receivers' inbox pointers
// (repeats are harmless: Bump is a max-merge, clients drop known seqs). Kafka mode only wakes
// the pump: the outbox row, or the Kafka record it became, already guarantees delivery (D16).
func (rt *Router) deliver(ctx context.Context, p int, msg proto.Message) {
	if rt.cfg.Bus != nil {
		rt.cfg.Bus.Wake(p)
		return
	}
	rt.startFanout(trace.From(ctx), msg)
}

// startFanout runs delivery after the ACK, on a context detached from the request: the CS
// may hang up once it has its ACK, and that must not cancel delivery to everyone else.
// This is the artifact's "hot path" (Sequencer → Fan-out directly). On success it deletes the
// message's outbox row; on failure it leaves the row for the sweeper (internal/relay), which
// is the durable path.
func (rt *Router) startFanout(tp string, msg proto.Message) {
	if rt.cfg.SkipFanout {
		slog.Warn("chaos: skipping fast-path fan-out; the outbox sweeper must deliver", "conv", msg.ConvID, "seq", msg.Seq)
		return
	}
	started := rt.background(func(ctx context.Context) {
		ctx = trace.With(ctx, tp) // the detached context keeps the request's trace (ZL-M7 A19)
		metrics.FanoutInflight.Add(1)
		start := time.Now()
		err := rt.cfg.Fanout.Deliver(ctx, msg)
		metrics.ObserveFanout(time.Since(start))
		metrics.FanoutInflight.Add(-1)
		if err != nil {
			slog.Warn("fanout incomplete; the outbox sweeper will retry", "conv", msg.ConvID, "seq", msg.Seq, "err", err)
			return
		}
		if err := rt.cfg.DoneOutbox(ctx, msg.ConvID, msg.Seq); err != nil {
			slog.Warn("could not clear outbox row; the sweeper will deliver it again (harmless)", "err", err)
		}
	})
	if !started {
		// Spill to the durable path: the outbox row committed with the message is still there,
		// and the sweeper delivers it within ~0.5–0.6s by poll. Nothing is lost; the
		// bulkhead only trades a little latency for bounded memory.
		metrics.FanoutSpilled.Add(1)
		slog.Warn("fan-out bulkhead full; leaving this message to the outbox sweeper", "conv", msg.ConvID, "seq", msg.Seq)
	}
}

// Fanout exposes the Router's fan-out so main can give the same instance to the sweeper.
func (rt *Router) Fanout() *fanout.Fanout { return rt.cfg.Fanout }

// forward sends the SEND to the owner core and relays its answer. The identity headers go
// along unchanged, plus a marker so the owner never forwards a second time.
//
// The owner's breaker (ZL-M6 WP5) turns a frozen owner into an immediate "retry" instead of a
// 5s wait per request; its lease expires within LeaseTTL anyway, and then a live core takes the
// partition over.
func (rt *Router) forward(ctx context.Context, owner sequencer.Owner, user, device string, in proto.SendMsg) (proto.AckMsg, error) {
	br := rt.breakers.For(owner.Addr)
	if !br.Allow() {
		metrics.BreakerOpen.Add(1)
		return proto.AckMsg{}, errRetry
	}
	body, _ := json.Marshal(in)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, owner.Addr+"/send", bytes.NewReader(body))
	if err != nil {
		return proto.AckMsg{}, err
	}
	req.Header.Set(HeaderUser, user)
	req.Header.Set(HeaderDevice, device)
	req.Header.Set(HeaderForwarded, rt.cfg.Node)
	req.Header.Set(trace.Header, trace.Child(trace.From(ctx)))
	slog.Debug("forwarding", "trace", trace.ID(trace.From(ctx)), "owner", owner.Node, "conv", in.ConvID)
	if rt.cfg.AuthSecret != nil {
		auth.SignRequest(rt.cfg.AuthSecret, req, time.Now())
	}
	resp, err := rt.client.Do(req)
	if err != nil {
		// Counted even when the request's context ended first: the CS gives up after its own
		// timeout, usually before ours, precisely because this owner is hanging.
		br.Failure()
		return proto.AckMsg{}, errRetry
	}
	br.Success()
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		var e proto.ErrorMsg
		json.NewDecoder(resp.Body).Decode(&e)
		return proto.AckMsg{}, errorFromOwner(resp.StatusCode, e)
	}
	var ack proto.AckMsg
	if err := json.NewDecoder(resp.Body).Decode(&ack); err != nil {
		return proto.AckMsg{}, errRetry
	}
	return ack, nil
}

// authorize writes a 403 and returns false if the user isn't a member of conv. Every
// endpoint that names a conversation calls it: reading someone else's chat via SYNC is as
// bad as writing into it.
func (rt *Router) authorize(w http.ResponseWriter, ctx context.Context, convID int64, user, ref string) bool {
	ok, err := rt.cfg.Members.IsMember(ctx, convID, user)
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, ref)
		return false
	}
	if !ok {
		writeErr(w, http.StatusForbidden, proto.CodeForbidden, ref)
		return false
	}
	return true
}

// cursorRequest decodes and authorizes a READ or DELIVERED body and clamps up_to_seq to the
// last real seq: the cursors only move forward, so one bogus huge value (bug or malice) would
// pin them forever. ok=false means an error was already written.
func (rt *Router) cursorRequest(w http.ResponseWriter, r *http.Request) (user string, in proto.ReadMsg, ok bool) {
	user, _, ok = identity(r)
	if !ok || httpx.DecodeBody(r, &in) != nil || in.ConvID <= 0 || in.UpToSeq < 0 {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return "", in, false
	}
	if !rt.authorize(w, r.Context(), in.ConvID, user, "") {
		return "", in, false
	}
	last, err := rt.cfg.Store.MaxSeq(r.Context(), in.ConvID)
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
		return "", in, false
	}
	in.UpToSeq = min(in.UpToSeq, last)
	return user, in, true
}

// handleRead moves the user's read cursor (READ): the badge cursor (sharded by user) and the
// receipt cursors (sharded by conv). Both are max-merges, so no partition owner is needed.
func (rt *Router) handleRead(w http.ResponseWriter, r *http.Request) {
	user, in, ok := rt.cursorRequest(w, r)
	if !ok {
		return
	}
	if err := rt.cfg.Inbox.MarkRead(r.Context(), user, in.ConvID, in.UpToSeq); err != nil {
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
		return
	}
	rt.moveReceipts(w, r.Context(), user, in.ConvID, in.UpToSeq, in.UpToSeq)
}

// handleDelivered moves the user's delivered cursor (DELIVERED, ZL-M4).
func (rt *Router) handleDelivered(w http.ResponseWriter, r *http.Request) {
	user, in, ok := rt.cursorRequest(w, r)
	if !ok {
		return
	}
	rt.moveReceipts(w, r.Context(), user, in.ConvID, in.UpToSeq, 0)
}

// moveReceipts stores the cursors before answering (so 204 means "stored") and, if they moved,
// tells the senders of the newly covered messages after answering (decision 18).
func (rt *Router) moveReceipts(w http.ResponseWriter, ctx context.Context, user string, conv, delivered, read int64) {
	mv, err := rt.cfg.Inbox.MoveReceipts(ctx, user, conv, delivered, read)
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
		return
	}
	w.WriteHeader(http.StatusNoContent)
	if mv.Moved() {
		rt.notifyReceipt(user, conv, mv)
	}
}

// notifyReceipt publishes a RECEIPT to the senders of messages in the moved range only, never
// to every member: in a 1,000-member group that is the difference between O(n) and O(n²)
// frames per round of reads (decision 16). Best-effort, on a detached context like fan-out.
//
// A full receipt bulkhead drops the notification (counted as receipts_shed): receipts are
// best-effort by design, the next cursor move covers the same messages, and the SYNC snapshot
// repairs a missed one. They have their own bulkhead so shedding them never touches messages.
func (rt *Router) notifyReceipt(user string, conv int64, mv inbox.CursorMove) {
	started := rt.receiptJob(func(ctx context.Context) {
		lo, hi := mv.Range()
		senders, err := rt.senders.get(ctx, conv, lo, hi, user, rt.cfg.Store.SendersIn)
		if err != nil || len(senders) == 0 {
			if err != nil {
				slog.Warn("receipt: sender lookup failed; the SYNC snapshot will repair it", "conv", conv, "err", err)
			}
			return
		}
		rc := proto.ReceiptMsg{ConvID: conv, User: user, DeliveredSeq: mv.DeliveredTo, ReadSeq: mv.ReadTo}
		if err := rt.cfg.Fanout.DeliverReceipt(ctx, rc, senders); err != nil {
			slog.Warn("receipt: publish incomplete; the SYNC snapshot will repair it", "conv", conv, "err", err)
		}
	})
	if !started {
		metrics.ReceiptsShed.Add(1)
	}
}

// handleSync returns one page of messages after from_seq (SYNC_MESSAGES, edge ⑭). Reads go
// straight to the Log; no owner is needed. A recall rewrites an old row, but a reader sees it either
// before or after the recall's transaction, both valid states, so any core may serve SYNC.
func (rt *Router) handleSync(w http.ResponseWriter, r *http.Request) {
	user, _, ok := identity(r)
	var in proto.SyncMsg
	if !ok || httpx.DecodeBody(r, &in) != nil || in.ConvID <= 0 || in.FromSeq < 0 {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	if !rt.authorize(w, r.Context(), in.ConvID, user, "") {
		return
	}
	rows, err := rt.syncRange(r.Context(), in.ConvID, in.FromSeq)
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
		return
	}
	msgs, cut := pageByBytes(rows, proto.SyncPageBytes)
	if cut {
		metrics.SyncPagesCut.Add(1)
	}
	res := proto.SyncResultMsg{ConvID: in.ConvID, FromSeq: in.FromSeq, Messages: msgs,
		More: cut || len(rows) == proto.SyncPageSize}
	// Only the page that catches the client up carries the snapshot (decision 19). Best-effort:
	// a Redis error costs the snapshot, not the messages.
	if !res.More {
		if rcpts, err := rt.cfg.Inbox.Receipts(r.Context(), in.ConvID); err == nil {
			res.Receipts = slices.DeleteFunc(rcpts, func(rc proto.ReceiptMsg) bool { return rc.User == user })
		}
		// The byte budget covers messages only; a group with thousands of receipt holders could
		// still push the final page past MaxFrame and bring the S1 lockout back. The snapshot is
		// best-effort repair, so an oversized one is dropped rather than the page (ZL-M6 review).
		if b, err := json.Marshal(res); err != nil || len(b)+1 > proto.MaxFrame {
			res.Receipts = nil
		}
	}
	writeJSON(w, http.StatusOK, res)
}

// syncRange reads one SYNC page (ZL-M8, handbook ch09 "replication buys read scale, never write
// capacity; replicas are stale by definition"). Pages come from the replica when there is one,
// with one check that makes it safe: the primary's last seq for the conversation (one index
// lookup, the cheap part of a SYNC). A FULL page is fine from anywhere: the client asks for the
// next one. A SHORT page tells the client "you are caught up", so if it stops below the
// primary's last seq the replica is behind, and this page is read again from the primary.
// That is read-your-writes: a client that just got an ACK always finds its message, even when
// the replica applies the WAL seconds late.
func (rt *Router) syncRange(ctx context.Context, conv, from int64) ([]proto.Message, error) {
	if rt.cfg.Replica == nil {
		return rt.cfg.Store.Range(ctx, conv, from, proto.SyncPageSize)
	}
	last, err := rt.cfg.Store.MaxSeq(ctx, conv)
	if err != nil {
		return nil, err
	}
	rows, err := rt.cfg.Replica.Range(ctx, conv, from, proto.SyncPageSize)
	if err == nil {
		end := from
		if len(rows) > 0 {
			end = rows[len(rows)-1].Seq
		}
		if len(rows) == proto.SyncPageSize || end >= last {
			metrics.SyncFromReplica.Add(1)
			return rows, nil
		}
	}
	// The replica is behind (or down): the primary answers, so a replica outage costs load, not
	// availability.
	metrics.SyncPrimaryFallback.Add(1)
	return rt.cfg.Store.Range(ctx, conv, from, proto.SyncPageSize)
}

// pageByBytes keeps the longest prefix of msgs whose JSON encoding fits in budget bytes, and
// reports whether it had to cut (ZL-M6, audit S1). Without it a page of 200 rows could encode to
// more than MaxFrame: the CS could never write that frame, closed the socket, and the client
// asked for the same page again on every reconnect. Two rules make it safe:
//   - sizes come from json.Marshal, the encoder the CS writes the frame with, so escaping
//     ('"' → 2 bytes, '<' → 6) is counted exactly as it will be sent;
//   - the first message is always kept, even alone over budget (a body is at most ~25 KiB
//     encoded), because an empty page would never move the client's cursor.
func pageByBytes(msgs []proto.Message, budget int) ([]proto.Message, bool) {
	used := 0
	for i, m := range msgs {
		b, err := json.Marshal(m)
		if err != nil {
			return msgs[:i], true
		}
		used += len(b) + 1 // +1 for the comma between array elements
		if used > budget && i > 0 {
			return msgs[:i], true
		}
		if used > budget {
			return msgs[:1], len(msgs) > 1
		}
	}
	return msgs, false
}

// handleInbox returns the sidebar (SYNC_CONVERSATIONS): conversations, last seq, unread.
// The first thing a cold-starting desktop asks for (artifact §5 "Cold start").
func (rt *Router) handleInbox(w http.ResponseWriter, r *http.Request) {
	user, _, ok := identity(r)
	if !ok {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	items, err := rt.cfg.Inbox.List(r.Context(), user, 50)
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
		return
	}
	writeJSON(w, http.StatusOK, proto.InboxResultMsg{Items: items})
}

// writeJSON and writeErr are the httpx writers under the names every handler here uses.
func writeJSON(w http.ResponseWriter, status int, v any) { httpx.WriteJSON(w, status, v) }

// writeErr: see writeJSON. ref is the client_msg_id of a failed SEND, "" otherwise.
func writeErr(w http.ResponseWriter, status int, code, ref string) {
	httpx.WriteErr(w, status, proto.ErrorMsg{Code: code, Ref: ref})
}
