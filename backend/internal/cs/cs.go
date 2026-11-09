// Package cs is the Connection Server (artifact §2 node "Connection Server", §3).
//
// A CS does exactly four things: hold sockets, know who is on them, translate frames into
// core HTTP calls, and push DELIVER frames that arrive on its Redis channel. No business
// logic, no database. It is the most-replicated process in the system, because it scales
// with the number of open sockets (RAM and file descriptors), not with messages per second.
//
// Per socket there are two goroutines:
//
//	reader: ReadFrame → dispatch → (HTTP to core) → enqueue reply
//	writer: drains the session's outbox → WriteFrame
//
// Every frame to a client goes through the outbox, so there's a single writer per socket
// and frames never interleave. The outbox is bounded: a client that can't keep up gets
// disconnected instead of eating the node's RAM (artifact §2 CS card, "Câu hỏi Staff").
package cs

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/huydang/backend/internal/auth"
	"github.com/huydang/backend/internal/breaker"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/httpx"
	"github.com/huydang/backend/internal/metrics"
	"github.com/huydang/backend/internal/registry"
	"github.com/huydang/backend/internal/trace"
	"github.com/redis/go-redis/v9"
)

// Socket timing. The client PINGs every 10s; readTimeout = 3 missed pings means the
// socket is dead (NAT dropped it, laptop slept) even if TCP never told us.
const (
	helloTimeout = 10 * time.Second
	readTimeout  = 30 * time.Second
	writeTimeout = 5 * time.Second
	sessionQueue = 256

	// maxHelloFrame bounds the first frame, before we know who the client is. An
	// unauthenticated socket gets the smallest possible budget.
	maxHelloFrame = 1024

	// defaultMaxConns caps open sockets per CS. Past the cap new sockets are closed at once:
	// refusing a few clients is better than the whole node running out of memory.
	defaultMaxConns = 10000
)

// Config wires a CS. Cores is the list of core base URLs to round-robin over.
//
// MediaURL (ZL-M3) is announced in HELLO_OK: the HTTP base for file uploads and downloads. The
// CS never touches file bytes itself; it only tells the client where to send them.
type Config struct {
	Node     string
	Cores    []string
	Registry *registry.Registry
	Redis    *redis.Client
	MaxConns int // 0 means defaultMaxConns
	MediaURL string

	// CallTimeout bounds one CS → core call (0 means 5s), and BreakerCooldown how long a core
	// that stopped answering is skipped before one probe (0 means breaker.DefaultCooldown).
	CallTimeout     time.Duration
	BreakerCooldown time.Duration

	// SendRate and SendBurst are each device's SEND budget (ZL-M6 WP10): 0 means
	// DefaultSendRate / DefaultSendBurst, a negative SendRate turns the limit off.
	SendRate  float64
	SendBurst int

	// AuthSecret (ZL-M7 A9): when set, HELLO must carry a device token that verifies and names
	// the same user and device, and every core call is signed so the core can tell it came from
	// a CS. nil keeps the trusting demo.
	AuthSecret []byte
}

// Server holds every live session on this node.
type Server struct {
	cfg      Config
	http     *http.Client
	breakers *breaker.Set // one per core URL (ZL-M6 WP5)
	retries  *retryBudget // caps failover retries at ~10% of calls (ZL-M7 A14)
	next     atomic.Uint64

	subscribed atomic.Bool // the delivery channel is being read (readiness, ZL-M6)

	mu       sync.Mutex
	sessions map[sessionKey]*session
	conns    sync.WaitGroup // one per handle goroutine, so Serve can wait for every cleanup
}

// sessionKey identifies a session by (user, device): one live socket per device.
type sessionKey struct{ user, device string }

// CheckNodeFree refuses to start a second CS under a node name that is already live (ZL-M6,
// audit A4): both would subscribe to cs:<node>, both would write every DELIVER meant for the
// other's sockets... and each would drop the ones it doesn't hold, so delivery would work by
// accident, half the time. A live CS is one with a subscriber on its channel; a CS killed with
// -9 has none (the kernel closes its socket), so a quick restart is never blocked, while a
// frozen one still is, correctly.
func CheckNodeFree(ctx context.Context, rdb *redis.Client, node string) error {
	ch := proto.ChannelIn(rdb.Options().DB, node)
	n, err := rdb.PubSubNumSub(ctx, ch).Result()
	if err != nil {
		return err
	}
	if n[ch] > 0 {
		return fmt.Errorf("a live CS already uses node name %q (it is subscribed to %s); pick another --node", node, ch)
	}
	return nil
}

// New builds a CS. Call Serve to start accepting.
func New(cfg Config) *Server {
	if cfg.CallTimeout <= 0 {
		cfg.CallTimeout = 5 * time.Second
	}
	if cfg.BreakerCooldown <= 0 {
		cfg.BreakerCooldown = breaker.DefaultCooldown
	}
	if cfg.SendRate == 0 {
		cfg.SendRate = DefaultSendRate
	}
	if cfg.SendBurst <= 0 {
		cfg.SendBurst = DefaultSendBurst
	}
	return &Server{cfg: cfg, http: httpx.NewClient(cfg.CallTimeout),
		breakers: breaker.NewSet(breaker.DefaultThreshold, cfg.BreakerCooldown, time.Now),
		retries:  newRetryBudget(defaultRetryRatio, retryBudgetMax),
		sessions: map[sessionKey]*session{}}
}

// Serve subscribes to this node's delivery channel, then accepts sockets until ctx ends.
// Subscribing FIRST matters: a client that connects and registers before we listen could
// have messages published to a channel nobody reads yet.
func (s *Server) Serve(ctx context.Context, ln net.Listener) error {
	sub := s.cfg.Redis.Subscribe(ctx, proto.ChannelIn(s.cfg.Redis.Options().DB, s.cfg.Node))
	if _, err := sub.Receive(ctx); err != nil {
		return fmt.Errorf("subscribe: %w", err)
	}
	s.subscribed.Store(true)
	go func() {
		s.deliverLoop(sub)
		s.subscribed.Store(false)
	}()
	go func() {
		<-ctx.Done()
		ln.Close()
		sub.Close()
		s.closeAll()
	}()
	limit := s.cfg.MaxConns
	if limit <= 0 {
		limit = defaultMaxConns
	}
	slots := make(chan struct{}, limit)
	slog.Info("cs listening", "addr", ln.Addr().String(), "max_conns", limit)
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				// Wait for every socket's cleanup (ZL-M6, audit shutdown (c)): each one unregisters
				// its device from Redis, and the caller closes the Redis client as soon as Serve
				// returns. Returning early raced those Unregisters, leaving stale entries for 30s.
				s.conns.Wait()
				return nil
			}
			return err
		}
		select {
		case slots <- struct{}{}:
			s.conns.Add(1)
			go func() {
				defer s.conns.Done()
				defer func() { <-slots }()
				s.handle(ctx, conn)
			}()
		default:
			metrics.CSMaxConnsRejects.Add(1)
			slog.Warn("MaxConns reached; refusing a socket", "max_conns", limit)
			conn.Close()
		}
	}
}

// deliverLoop turns each fan-out Envelope into DELIVER frames for the sockets this node
// holds (edge ⑪, receiving side). A target we don't hold (it just disconnected, or the
// registry was stale) is skipped: that device will SYNC when it comes back.
//
// Re-subscribe = resync (ZL-M6, audit C2). go-redis reconnects a dropped pub/sub connection and
// subscribes again by itself. Every PUBLISH in between reached nobody, yet returned no error, so
// the publisher deleted its outbox row and the sockets here,
// still open, never noticed a gap. A subscription confirmation after the first one is the only
// trace of that; on it we hang up every socket, and each client reconnects and runs INBOX → SYNC,
// which finds the messages through the inbox pointers that were bumped before the PUBLISH.
func (s *Server) deliverLoop(sub *redis.PubSub) {
	for v := range sub.ChannelWithSubscriptions() {
		if sc, ok := v.(*redis.Subscription); ok {
			if sc.Kind == "subscribe" {
				metrics.CSResubscribes.Add(1)
				slog.Warn("delivery channel re-subscribed; messages published meanwhile were lost, closing every socket so clients resync",
					"sessions", s.count())
				s.closeAll()
			}
			continue
		}
		m, ok := v.(*redis.Message)
		if !ok {
			continue
		}
		var env proto.Envelope
		if err := json.Unmarshal([]byte(m.Payload), &env); err != nil {
			slog.Warn("bad envelope", "err", err)
			continue
		}
		if env.Receipt != nil {
			for _, t := range env.Targets {
				if sess := s.lookup(t.User, t.Device); sess != nil && sess.v >= 2 {
					sess.enqueue(proto.Receipt, env.Receipt)
				}
			}
			continue
		}
		for _, t := range env.Targets {
			if sess := s.lookup(t.User, t.Device); sess != nil {
				m := env.Msg
				if sess.v < 3 {
					m = forPreV3(m)
				}
				if sess.v < 2 {
					m = forV1(m)
				}
				sess.enqueue(proto.Deliver, m)
				slog.Debug("delivered", "trace", trace.ID(env.Trace), "user", t.User, "device", t.Device, "conv", m.ConvID, "seq", m.Seq)
			}
		}
	}
}

// handle owns one socket for its whole life: handshake, register, read loop, cleanup.
func (s *Server) handle(ctx context.Context, conn net.Conn) {
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(helloTimeout))
	typ, body, err := proto.ReadFrameMax(conn, maxHelloFrame)
	if err != nil || typ != proto.Hello {
		return
	}
	var hello proto.HelloMsg
	if json.Unmarshal(body, &hello) != nil || hello.V < proto.MinProtocolVersion || hello.V > proto.ProtocolVersion ||
		hello.User == "" || hello.Device == "" || !s.authenticated(hello) {
		conn.SetWriteDeadline(time.Now().Add(writeTimeout))
		proto.WriteFrame(conn, proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "bad HELLO"})
		return
	}

	// HELLO_OK goes into the outbox FIRST (ZL-M6, audit C3). Once add() has run, deliverLoop can
	// queue a DELIVER for this device (a fan-out that read the registry an instant earlier), and
	// the outbox is FIFO: a DELIVER queued before HELLO_OK reached the client first, and a client
	// that requires HELLO_OK as the first frame dropped the connection.
	sess := newSession(conn, hello.User, hello.Device, hello.V)
	if s.cfg.SendRate > 0 {
		sess.sends = newBucket(s.cfg.SendRate, s.cfg.SendBurst, time.Now)
	}
	sess.enqueue(proto.HelloOK, proto.HelloOKMsg{Node: s.cfg.Node, Media: s.cfg.MediaURL})
	go sess.writeLoop()
	s.add(sess)
	defer s.remove(sess)
	// A HELLO that was still being read when shutdown began lands here AFTER closeAll ran, so
	// nothing would ever close this socket, and Serve, waiting for every socket's cleanup, would
	// never return (found in the ZL-M6 review). ctx is cancelled before closeAll runs, so either
	// closeAll saw this session or this check sees the cancellation.
	if ctx.Err() != nil {
		return
	}
	if err := s.cfg.Registry.Register(ctx, sess.user, sess.device, s.cfg.Node); err != nil {
		slog.Warn("registry register failed; deliveries will fall back to SYNC", "err", err)
	}
	slog.Info("session open", "user", sess.user, "device", sess.device)

	for {
		conn.SetReadDeadline(time.Now().Add(readTimeout))
		typ, body, err := proto.ReadFrame(conn)
		if err != nil {
			return
		}
		s.dispatch(ctx, sess, typ, body)
	}
}

// authenticated reports whether hello may open a session (ZL-M7 A9, edge ③). Without a secret
// every HELLO may. With one, its token must verify (signature, expiry, issuer, audience) and name
// exactly this user AND device: a valid token for alice's laptop must not open alice's phone,
// or stealing one device's token would let you impersonate all of them. A refusal is logged
// with the reason for the operator; the client only sees "bad HELLO".
func (s *Server) authenticated(hello proto.HelloMsg) bool {
	if s.cfg.AuthSecret == nil {
		return true
	}
	c, err := auth.Verify(s.cfg.AuthSecret, hello.Token, time.Now())
	if err == nil && (c.Sub != hello.User || c.Dev != hello.Device) {
		err = fmt.Errorf("token is for %s/%s", c.Sub, c.Dev)
	}
	if err != nil {
		slog.Warn("HELLO refused", "user", hello.User, "device", hello.Device, "err", err)
		return false
	}
	return true
}

// dispatch maps one client frame to its core endpoint and reply frame. Requests from one
// socket are handled in order on the reader goroutine, which keeps a device's SENDs in the
// order the user typed them.
func (s *Server) dispatch(ctx context.Context, sess *session, typ proto.Type, body []byte) {
	switch typ {
	case proto.Ping:
		// Refresh, never claim (ZL-M6, audit C5): a PING that sat behind a slow SEND on this socket
		// can arrive after the device already moved to another CS. Claiming would point the
		// registry back here, and this socket's cleanup would then delete the entry, leaving the
		// device unreachable until its next PING. Only HELLO claims.
		s.cfg.Registry.Refresh(ctx, sess.user, sess.device, s.cfg.Node)
		sess.enqueue(proto.Pong, struct{}{})
	case proto.Send:
		s.relay(ctx, sess, "/send", &proto.SendMsg{}, body, proto.Ack, &proto.AckMsg{})
	case proto.Read:
		s.queueCursor(ctx, sess, "/read", body)
	case proto.Delivered:
		s.queueCursor(ctx, sess, "/delivered", body)
	case proto.Sync:
		s.relay(ctx, sess, "/sync", &proto.SyncMsg{}, body, proto.SyncResult, &proto.SyncResultMsg{})
	case proto.Inbox:
		s.relay(ctx, sess, "/inbox", &struct{}{}, body, proto.InboxResult, &proto.InboxResultMsg{})
	default:
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "unknown frame " + typ.String()})
	}
}

// queueCursor hands a DELIVERED or READ to the socket's cursor flusher instead of calling the
// core on the reader goroutine. Found by `chat sim` at 1000 users: relayed in line, a busy group
// member's DELIVERED (one per conversation every 300ms) and READ calls sat in front of its SENDs,
// and "✓ sent" p99 reached 600ms while the core answered SENDs in 5ms. Both frames have no reply
// and the core max-merges them, so neither their order nor the values in between matter: only
// the highest seq per conversation is kept and sent. SENDs stay in order on the reader goroutine.
// Distinct cursor keys have the same pending budget as the outbox; overflow closes the socket
// so arbitrary conversation IDs cannot grow a queue while a core is slow.
func (s *Server) queueCursor(ctx context.Context, sess *session, path string, body []byte) {
	var in proto.ReadMsg // DeliveredMsg is the same type
	if err := json.Unmarshal(body, &in); err != nil {
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "bad payload"})
		return
	}
	sess.curMu.Lock()
	if ctx.Err() != nil || sess.ctx.Err() != nil {
		sess.curMu.Unlock()
		return
	}
	if sess.cursors == nil {
		sess.cursors = map[cursorKey]int64{}
	}
	k := cursorKey{path, in.ConvID}
	v, ok := sess.cursors[k]
	if !ok && len(sess.cursors) >= sessionQueue {
		sess.curMu.Unlock()
		slog.Warn("session cursor queue full; cutting a client", "user", sess.user, "device", sess.device)
		sess.close()
		return
	}
	if !ok || in.UpToSeq > v {
		sess.cursors[k] = in.UpToSeq
	}
	start := !sess.flushing
	sess.flushing = true
	sess.curMu.Unlock()
	if start {
		go s.flushCursors(ctx, sess)
	}
}

// flushCursors sends the waiting cursor updates, one core call at a time per socket (so one
// device can't fan out into many concurrent calls), until none is left. A failure answers with
// the same ref-less "retry" ERROR the in-line relay used to send.
func (s *Server) flushCursors(ctx context.Context, sess *session) {
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(sess.ctx, cancel)
	defer stop()
	defer cancel()
	for {
		sess.curMu.Lock()
		if ctx.Err() != nil || sess.ctx.Err() != nil {
			sess.cursors = nil
			sess.flushing = false
			sess.curMu.Unlock()
			return
		}
		batch := sess.cursors
		sess.cursors = nil
		if len(batch) == 0 {
			sess.flushing = false
			sess.curMu.Unlock()
			return
		}
		sess.curMu.Unlock()
		for k, up := range batch {
			if ctx.Err() != nil || sess.ctx.Err() != nil {
				break
			}
			msg := proto.ReadMsg{ConvID: k.conv, UpToSeq: up}
			if err := s.call(trace.With(ctx, trace.New()), sess, k.path, &msg, nil); err != nil {
				e := proto.ErrorMsg{Code: proto.CodeRetry}
				var ce *callError
				if errors.As(err, &ce) {
					e.Code = ce.code
				}
				sess.enqueue(proto.Error, e)
			}
		}
	}
}

// relay decodes the frame into req, calls the core, and enqueues the reply (or an ERROR).
// A reply type of 0 means "no reply on success" (READ is fire-and-forget).
func (s *Server) relay(ctx context.Context, sess *session, path string, req any, body []byte, replyType proto.Type, reply any) {
	start := time.Now()
	ctx = trace.With(ctx, trace.New()) // ZL-M7 A19: every client request starts a trace here
	ref := ""
	if err := json.Unmarshal(body, req); err != nil {
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "bad payload"})
		return
	}
	if m, ok := req.(*proto.SendMsg); ok {
		ref = m.ClientMsgID
		slog.Debug("send", "trace", trace.ID(trace.From(ctx)), "user", sess.user, "device", sess.device, "conv", m.ConvID, "ref", ref)
		if m.Kind != "" && sess.v < 2 {
			sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Ref: ref, Message: "kind needs protocol v2"})
			return
		}
		if len(m.Sealed) > 0 && sess.v < 3 {
			sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Ref: ref, Message: "sealed needs protocol v3"})
			return
		}
		// Per-device rate limit (ZL-M6 WP10), checked before any core call so a flood costs
		// the cores nothing. The refused SEND committed nothing; the client resends it, in order.
		if sess.sends != nil {
			if ok, wait := sess.sends.take(); !ok {
				metrics.RateLimited.Add(1)
				e := proto.ErrorMsg{Code: proto.CodeRateLimited, Ref: ref, RetryAfterMs: max(1, wait.Milliseconds())}
				if sess.v < 2 {
					e = errorForV1(e)
				}
				sess.enqueue(proto.Error, e)
				return
			}
		}
	}
	if err := s.call(ctx, sess, path, req, reply); err != nil {
		e := proto.ErrorMsg{Code: proto.CodeRetry, Ref: ref}
		if m, ok := req.(*proto.SyncMsg); ok {
			e.ConvID = m.ConvID
		}
		var ce *callError
		if errors.As(err, &ce) {
			e.Code, e.Expect = ce.code, ce.expect
		}
		if sess.v < 2 {
			e = errorForV1(e) // a core's new final codes reach DeskFlow as ones it knows
		}
		sess.enqueue(proto.Error, e)
		return
	}
	if r, ok := reply.(*proto.SyncResultMsg); ok && sess.v < 3 {
		syncForPreV3(r)
	}
	if r, ok := reply.(*proto.SyncResultMsg); ok && sess.v < 2 {
		syncForV1(r)
	}
	if replyType != 0 {
		sess.enqueue(replyType, reply)
	}
	if replyType == proto.Ack {
		metrics.AckLatency.Observe(time.Since(start)) // ZL-M7 A13: the SLI `chat slo` reads
	}
}

// callError carries the core's error code (forbidden, bad_request, retry, out_of_order, and the final not_allowed) and,
// for out_of_order, the dev_seq the core expects, back to relay.
type callError struct {
	code   string
	expect int64
}

// Error makes callError an error.
func (e *callError) Error() string { return "core: " + e.code }

// call POSTs to a core, trying each core once starting from a rotating index (edge ④).
//
// Retrying a SEND on another core is safe ONLY because of dedupe: if core A committed the
// message and then died before answering, core B will find (device, client_msg_id) and
// return the original ACK. Without durable dedupe, this innocent-looking retry loop would
// create duplicate messages every time a core crashed.
//
// 4xx answers are final (retrying a forbidden request elsewhere won't help); 5xx and
// network errors move on to the next core.
//
// Each core has a circuit breaker (ZL-M6 WP5): a core that stopped answering is skipped without
// waiting for its timeout, then probed once per cooldown. If every core is skipped, the client
// gets "retry" at once, which beats making it wait 5s for an answer that won't come.
func (s *Server) call(ctx context.Context, sess *session, path string, in, out any) error {
	payload, err := json.Marshal(in)
	if err != nil {
		return err
	}
	cores := s.cfg.Cores
	start := s.next.Add(1)
	var last error = &callError{code: proto.CodeRetry}
	s.retries.deposit()
	attempts := 0
	for i := range len(cores) {
		base := cores[(start+uint64(i))%uint64(len(cores))]
		br := s.breakers.For(base)
		if !br.Allow() {
			metrics.BreakerOpen.Add(1)
			continue
		}
		if attempts > 0 && !s.retries.withdraw() {
			metrics.RetryBudgetExhausted.Add(1)
			return last
		}
		attempts++
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+path, bytes.NewReader(payload))
		if err != nil {
			return err
		}
		req.Header.Set(proto.HeaderUser, sess.user)
		req.Header.Set(proto.HeaderDevice, sess.device)
		if tp := trace.From(ctx); tp != "" {
			req.Header.Set(trace.Header, tp)
		}
		if s.cfg.AuthSecret != nil {
			auth.SignRequest(s.cfg.AuthSecret, req, time.Now())
		}
		resp, err := s.http.Do(req)
		if err != nil {
			if ctx.Err() == nil {
				br.Failure()
			}
			last = err
			continue
		}
		br.Success()
		err = decodeResponse(resp, out)
		resp.Body.Close()
		if resp.StatusCode >= 500 {
			last = err
			continue
		}
		return err
	}
	return last
}

// decodeResponse reads a core answer: on 2xx into out (if any), otherwise into a callError.
func decodeResponse(resp *http.Response, out any) error {
	if resp.StatusCode >= 300 {
		var e proto.ErrorMsg
		json.NewDecoder(resp.Body).Decode(&e)
		if e.Code == "" {
			e.Code = proto.CodeRetry
		}
		return &callError{code: e.Code, expect: e.Expect}
	}
	if out == nil || resp.StatusCode == http.StatusNoContent {
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

// add registers a session locally. If the same device already had a socket here (it
// reconnected before we noticed the old one died), the old one is closed: one device, one
// socket, otherwise DELIVERs could go to a dead connection.
func (s *Server) add(sess *session) {
	key := sessionKey{sess.user, sess.device}
	s.mu.Lock()
	old := s.sessions[key]
	s.sessions[key] = sess
	s.mu.Unlock()
	if old != nil {
		old.close()
	}
}

// remove drops the session and, only if it was still the CURRENT session for that device,
// clears the registry entry.
//
// The "only if current" check matters when a device reconnects to the same CS: add() swaps in
// the new session and closes the old socket, and the old goroutine then runs remove(). Its
// registry entry (bob/pc → this node) is identical to the new one, so the node comparison in
// registry.Unregister can't tell them apart; only the local map knows which socket is current.
// Without this check the cleanup of the dead socket erased the live one's entry (review
// finding #2). It uses a fresh context because the server context may be cancelled already.
func (s *Server) remove(sess *session) {
	key := sessionKey{sess.user, sess.device}
	s.mu.Lock()
	current := s.sessions[key] == sess
	if current {
		delete(s.sessions, key)
	}
	s.mu.Unlock()
	sess.close()
	if !current {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	s.cfg.Registry.Unregister(ctx, sess.user, sess.device, s.cfg.Node)
	slog.Info("session closed", "user", sess.user, "device", sess.device)
}

// lookup finds the live session for a device on this node, or nil.
func (s *Server) lookup(user, device string) *session {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sessions[sessionKey{user, device}]
}

// Subscribed is the CS's readiness check: nil while its delivery channel is being read. A CS
// that accepts sockets but can't receive fan-out would ACK sends and deliver nothing.
func (s *Server) Subscribed() error {
	if !s.subscribed.Load() {
		return errors.New("delivery channel not subscribed")
	}
	return nil
}

// Sessions reports how many sockets this node holds (the cs_sessions gauge).
func (s *Server) Sessions() int { return s.count() }

// count reports how many sessions this node holds.
func (s *Server) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.sessions)
}

// closeAll hangs up every socket at shutdown. Clients reconnect (with jitter) to another CS.
func (s *Server) closeAll() {
	s.mu.Lock()
	all := make([]*session, 0, len(s.sessions))
	for _, sess := range s.sessions {
		all = append(all, sess)
	}
	s.mu.Unlock()
	for _, sess := range all {
		sess.close()
	}
}
