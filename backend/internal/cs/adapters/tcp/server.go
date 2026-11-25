// Package tcp is the Connection Server (artifact §2 node "Connection Server", §3).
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
package tcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/cs/adapters/corehttp"
	appsession "github.com/huydang/backend/internal/cs/application/session"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/platform/observability/trace"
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

// Config wires a CS. Core reaches the cores (round-robin over their base URLs), Presence records
// which device is on this node, and Subscriber reads this node's delivery channel. The cmd layer
// builds the Redis adapters; nothing here names a Redis type.
//
// MediaURL (ZL-M3) is announced in HELLO_OK: the HTTP base for file uploads and downloads. The
// CS never touches file bytes itself; it only tells the client where to send them.
type Config struct {
	Node       string
	Core       *corehttp.Client
	Presence   Presence
	Subscriber Subscriber
	MaxConns   int // 0 means defaultMaxConns
	MediaURL   string

	// SendRate and SendBurst are each device's SEND budget (ZL-M6 WP10): 0 means
	// DefaultSendRate / DefaultSendBurst, a negative SendRate turns the limit off.
	SendRate  float64
	SendBurst int

	// AuthSecret (ZL-M7 A9): when set, HELLO must carry a device token that verifies and names
	// the same user and device. The corehttp client is given the same secret and signs every core
	// call, so the core can tell it came from a CS. nil keeps the trusting demo.
	AuthSecret []byte

	// Revocations is checked at HELLO for a token that carries a sid. nil skips the check (auth
	// off, or a CS wired without the auth service).
	Revocations Revocations

	// Leeway is how long past its exp a token's socket stays open: 0 means auth.Leeway (the
	// same skew allowance Verify gives), a negative value means none. Tests use it to avoid the
	// 30 s wait.
	Leeway time.Duration
}

// Server holds every live session on this node.
type Server struct {
	cfg Config

	subscribed atomic.Bool // the delivery channel is being read (readiness, ZL-M6)

	mu       sync.Mutex
	sessions map[sessionKey]*session
	conns    sync.WaitGroup // one per handle goroutine, so Serve can wait for every cleanup
}

// sessionKey identifies a session by (user, device): one live socket per device.
type sessionKey struct{ user, device string }

// New builds a CS. Call Serve to start accepting.
func New(cfg Config) *Server {
	if cfg.SendRate == 0 {
		cfg.SendRate = appsession.DefaultSendRate
	}
	if cfg.SendBurst <= 0 {
		cfg.SendBurst = appsession.DefaultSendBurst
	}
	return &Server{cfg: cfg, sessions: map[sessionKey]*session{}}
}

// Serve subscribes to this node's delivery channel, then accepts sockets until ctx ends.
// Subscribing FIRST matters: a client that connects and registers before we listen could
// have messages published to a channel nobody reads yet.
func (s *Server) Serve(ctx context.Context, ln net.Listener) error {
	sub, done, err := s.cfg.Subscriber.Subscribe(ctx, s.deliver, s.kick, s.resubscribed)
	if err != nil {
		return fmt.Errorf("subscribe: %w", err)
	}
	s.subscribed.Store(true)
	go func() {
		<-done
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

// deliver turns each core Envelope into frames for the sockets this node holds (edge ⑪,
// receiving side): PUSH per queue entry, SYNC_NEEDED, or RECEIPT. A target we don't hold (it just
// disconnected, or the registry was stale) is skipped: the device finds the entries by VERIFY or
// PULL when it is back.
func (s *Server) deliver(env proto.Envelope) {
	if env.Receipt != nil {
		for _, t := range env.Targets {
			if sess := s.lookup(t.User, t.Device); sess != nil {
				sess.enqueue(proto.Receipt, env.Receipt)
			}
		}
	}
	for _, p := range env.Pushes {
		sess := s.lookup(p.User, p.Device)
		if sess == nil {
			continue
		}
		for _, e := range p.Entries {
			sess.enqueue(proto.Push, e)
		}
		slog.Debug("pushed", "trace", trace.ID(env.Trace), "user", p.User, "device", p.Device, "entries", len(p.Entries))
	}
	for _, t := range env.SyncNeeded {
		if sess := s.lookup(t.User, t.Device); sess != nil {
			sess.enqueue(proto.SyncNeeded, proto.SyncNeededMsg{})
		}
	}
}

// kick closes every socket whose token carried sid, after telling it why. Several devices of one
// account session can be connected at once (one sid per login, one login per device, but a
// device reconnects under the same sid), so this matches on sid, not on (user, device).
func (s *Server) kick(sid string) {
	if sid == "" {
		return
	}
	s.mu.Lock()
	var hit []*session
	for _, sess := range s.sessions {
		if sess.sid == sid {
			hit = append(hit, sess)
		}
	}
	s.mu.Unlock()
	for _, sess := range hit {
		slog.Info("session revoked; closing", "user", sess.user, "device", sess.device, "sid", sid)
		sess.finish(proto.ErrorMsg{Code: proto.CodeSessionRevoked, Message: "session ended"})
	}
}

// resubscribed is called when the delivery channel was re-subscribed.
//
// Re-subscribe = resync (ZL-M6, audit C2). go-redis reconnects a dropped pub/sub connection and
// subscribes again by itself. Every PUBLISH in between reached nobody, yet returned no error. The
// queue still has those entries, and the next PONG's last_action_id would reveal them, but hanging
// up is faster: each client reconnects and PULLs from its ack point at once.
func (s *Server) resubscribed() {
	metrics.CSResubscribes.Add(1)
	slog.Warn("delivery channel re-subscribed; messages published meanwhile were lost, closing every socket so clients resync",
		"sessions", s.count())
	s.closeAll()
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
		hello.User == "" || hello.Device == "" {
		refuseHello(conn, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "bad HELLO (protocol v5 only)"})
		return
	}
	claims, refusal := s.authenticated(ctx, hello)
	if refusal != nil {
		refuseHello(conn, *refusal)
		return
	}
	// v2: HELLO registers the device and its queue, so even a receive-only device is a fan-out
	// target. A revoked device or disabled user is refused here; a core that can't be reached is
	// not a reason to refuse (the device was registered before, or will be on the next HELLO).
	var reg proto.RegisterDeviceResult
	if err := s.cfg.Core.Call(ctx, hello.User, hello.Device, "/register_device", nil, &reg); err != nil {
		var ce *corehttp.CallError
		if errors.As(err, &ce) && ce.Code == proto.CodeForbidden {
			refuseHello(conn, proto.ErrorMsg{Code: proto.CodeForbidden, Message: "device not allowed"})
			return
		}
		slog.Warn("device registration failed; continuing", "user", hello.User, "device", hello.Device, "err", err)
	}

	// HELLO_OK goes into the outbox FIRST (ZL-M6, audit C3). Once add() has run, deliver can
	// queue a DELIVER for this device (a fan-out that read the registry an instant earlier), and
	// the outbox is FIFO: a DELIVER queued before HELLO_OK reached the client first, and a client
	// that requires HELLO_OK as the first frame dropped the connection.
	sess := newSession(conn, hello.User, hello.Device, hello.V)
	sess.sid = claims.Sid
	if s.cfg.AuthSecret != nil {
		// The socket does not outlive its access token. The client reconnects with a fresh one
		// (fetched from the auth service), which is also what makes a revoked session's refresh
		// token useless: after at most one token life the old socket is gone even if a kick was
		// missed.
		sess.expiry = time.AfterFunc(time.Until(time.Unix(claims.Exp, 0).Add(s.leeway())), func() {
			slog.Info("access token expired; closing", "user", sess.user, "device", sess.device)
			sess.finish(proto.ErrorMsg{Code: proto.CodeTokenExpired, Message: "access token expired"})
		})
	}
	if s.cfg.SendRate > 0 {
		sess.sends = appsession.NewBucket(s.cfg.SendRate, s.cfg.SendBurst, time.Now)
		sess.frames = appsession.NewBucket(s.cfg.SendRate, s.cfg.SendBurst, time.Now)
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
	if err := s.cfg.Presence.Register(ctx, sess.user, sess.device, s.cfg.Node); err != nil {
		slog.Warn("registry register failed; pushes will be found by VERIFY or PULL", "err", err)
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

// refuseHello answers a refused HELLO with one ERROR and lets the caller hang up. A v1 client gets
// the code it knows.
func refuseHello(conn net.Conn, e proto.ErrorMsg) {
	conn.SetWriteDeadline(time.Now().Add(writeTimeout))
	proto.WriteFrame(conn, proto.Error, e)
}

// leeway is how long past exp a token's socket stays open.
func (s *Server) leeway() time.Duration {
	switch {
	case s.cfg.Leeway < 0:
		return 0
	case s.cfg.Leeway == 0:
		return auth.Leeway
	}
	return s.cfg.Leeway
}

// authenticated decides whether hello may open a session (ZL-M7 A9, edge ③). Without a secret
// every HELLO may. With one, its token must verify (signature, expiry, issuer, audience) and name
// exactly this user AND device: a valid token for alice's laptop must not open alice's phone,
// or stealing one device's token would let you impersonate all of them. A token that carries a
// sid must also not be revoked: logout leaves a deny key for the rest of the token's life, so a
// copied access token stops working at once. If Redis cannot answer, the HELLO is refused with
// retry (fail closed). A refusal is logged with the reason for the operator; the client only sees
// the code.
func (s *Server) authenticated(ctx context.Context, hello proto.HelloMsg) (auth.Claims, *proto.ErrorMsg) {
	if s.cfg.AuthSecret == nil {
		return auth.Claims{}, nil
	}
	c, err := auth.Verify(s.cfg.AuthSecret, hello.Token, time.Now())
	if err == nil && (c.Sub != hello.User || c.Dev != hello.Device) {
		err = fmt.Errorf("token is for %s/%s", c.Sub, c.Dev)
	}
	if err != nil {
		slog.Warn("HELLO refused", "user", hello.User, "device", hello.Device, "err", err)
		return c, &proto.ErrorMsg{Code: proto.CodeUnauthenticated, Message: "bad token"}
	}
	if c.Sid != "" && s.cfg.Revocations != nil {
		revoked, err := s.cfg.Revocations.Revoked(ctx, c.Sid)
		if err != nil {
			slog.Warn("HELLO refused: revocation check failed", "user", hello.User, "device", hello.Device, "err", err)
			return c, &proto.ErrorMsg{Code: proto.CodeRetry, Message: "try again"}
		}
		if revoked {
			slog.Warn("HELLO refused: session revoked", "user", hello.User, "device", hello.Device, "sid", c.Sid)
			return c, &proto.ErrorMsg{Code: proto.CodeSessionRevoked, Message: "session ended"}
		}
	}
	return c, nil
}

// dispatch handles one frame from a client. Requests the core answers are relayed over HTTP;
// cursors are coalesced first (ZL-M9).
func (s *Server) dispatch(ctx context.Context, sess *session, typ proto.Type, body []byte) {
	switch typ {
	case proto.Ping:
		head, err := s.cfg.Presence.Refresh(ctx, sess.user, sess.device, s.cfg.Node)
		if err != nil {
			slog.Debug("presence refresh failed", "err", err)
		}
		sess.enqueue(proto.Pong, proto.PongMsg{LastActionID: head})
	case proto.SendBatch:
		s.sendBatch(ctx, sess, body)
	case proto.Verify:
		s.relay(ctx, sess, "/verify", &proto.VerifyMsg{}, body, proto.PushMiss, &proto.PushMissMsg{})
	case proto.SyncBatch:
		s.relay(ctx, sess, "/sync_batch", &proto.SyncBatchMsg{}, body, proto.SyncBatchResult, &proto.SyncBatchResultMsg{})
	case proto.Read:
		s.queueCursor(ctx, sess, "/read", body)
	case proto.Delivered:
		s.queueCursor(ctx, sess, "/delivered", body)
	case proto.DeliveredBatch:
		s.relay(ctx, sess, "/delivered_batch", &proto.DeliveredBatchMsg{}, body, 0, nil)
	case proto.Inbox:
		s.relay(ctx, sess, "/inbox", &struct{}{}, body, proto.InboxResult, &proto.InboxResultMsg{})
	default:
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "unknown frame " + typ.String()})
	}
}

// queueCursor folds a READ or DELIVERED into the session's pending cursors (ZL-M9 RC-14): a burst
// of them becomes one core call per conversation, the highest id winning.
func (s *Server) queueCursor(ctx context.Context, sess *session, path string, body []byte) {
	var in proto.ReadMsg // DeliveredMsg is the same type
	if err := json.Unmarshal(body, &in); err != nil {
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "bad payload"})
		return
	}
	dead := func() bool { return ctx.Err() != nil || sess.ctx.Err() != nil }
	switch sess.cursors.Add(appsession.CursorKey{Path: path, Conv: in.ConvID}, in.UpToID, dead) {
	case appsession.CursorFull:
		slog.Warn("session cursor queue full; cutting a client", "user", sess.user, "device", sess.device)
		sess.close()
	case appsession.CursorStart:
		go s.flushCursors(ctx, sess)
	}
}

// flushCursors sends the session's coalesced cursors to the core until none are left.
func (s *Server) flushCursors(ctx context.Context, sess *session) {
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(sess.ctx, cancel)
	defer stop()
	defer cancel()
	dead := func() bool { return ctx.Err() != nil || sess.ctx.Err() != nil }
	for {
		batch := sess.cursors.Take(dead)
		if batch == nil {
			return
		}
		for k, up := range batch {
			if dead() {
				break
			}
			msg := proto.ReadMsg{ConvID: k.Conv, UpToID: up}
			if err := s.cfg.Core.Call(trace.With(ctx, trace.New()), sess.user, sess.device, k.Path, &msg, nil); err != nil {
				e := proto.ErrorMsg{Code: proto.CodeRetry, ConvID: k.Conv}
				var ce *corehttp.CallError
				if errors.As(err, &ce) {
					e.Code = ce.Code
				}
				sess.enqueue(proto.Error, e)
			}
		}
	}
}

// sendBatch relays a SEND_BATCH. The per-device rate limit (ZL-M6) is taken per message, in
// order: the first message over it and every one after it answer RATE_LIMITED with the wait,
// and only the prefix before it reaches the core, so the client resends the rest in order.
func (s *Server) sendBatch(ctx context.Context, sess *session, body []byte) {
	start := time.Now()
	ctx = trace.With(ctx, trace.New()) // ZL-M7 A19: every client request starts a trace here
	var in proto.SendBatchMsg
	if err := json.Unmarshal(body, &in); err != nil || len(in.Msgs) == 0 {
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, ConvID: in.ConvID, Message: "bad payload"})
		return
	}
	allowed := len(in.Msgs)
	var wait time.Duration
	if sess.sends != nil {
		for i := range in.Msgs {
			if ok, w := sess.sends.Take(); !ok {
				allowed, wait = i, w
				metrics.RateLimited.Add(int64(len(in.Msgs) - i))
				break
			}
		}
	}
	ack := proto.AckBatchMsg{ConvID: in.ConvID}
	if allowed > 0 {
		req := proto.SendBatchMsg{ConvID: in.ConvID, Msgs: in.Msgs[:allowed]}
		slog.Debug("send", "trace", trace.ID(trace.From(ctx)), "user", sess.user, "device", sess.device, "conv", in.ConvID, "msgs", allowed)
		if err := s.cfg.Core.Call(ctx, sess.user, sess.device, "/send_batch", &req, &ack); err != nil {
			e := proto.ErrorMsg{Code: proto.CodeRetry, ConvID: in.ConvID}
			var ce *corehttp.CallError
			if errors.As(err, &ce) {
				e.Code = ce.Code
			}
			sess.enqueue(proto.Error, e)
			return
		}
	}
	for _, m := range in.Msgs[allowed:] {
		ack.Results = append(ack.Results, proto.AckResult{ClientMsgID: m.ClientMsgID, Status: proto.StatusRateLimited,
			RetryAfterMs: max(1, wait.Milliseconds())})
	}
	sess.enqueue(proto.AckBatch, &ack)
	metrics.AckLatency.Observe(time.Since(start)) // ZL-M7 A13: the SLI `chat slo` reads
}

// relay forwards one request to a core and writes its answer (replyType 0: no answer frame). A
// failure becomes an ERROR carrying the conversation, so the client knows which request failed.
func (s *Server) relay(ctx context.Context, sess *session, path string, req any, body []byte, replyType proto.Type, reply any) {
	ctx = trace.With(ctx, trace.New()) // ZL-M7 A19: every client request starts a trace here
	if err := json.Unmarshal(body, req); err != nil {
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "bad payload"})
		return
	}
	if err := s.cfg.Core.Call(ctx, sess.user, sess.device, path, req, reply); err != nil {
		e := proto.ErrorMsg{Code: proto.CodeRetry}
		if m, ok := req.(*proto.SyncBatchMsg); ok {
			e.ConvID = m.ConvID
		}
		var ce *corehttp.CallError
		if errors.As(err, &ce) {
			e.Code = ce.Code
		}
		sess.enqueue(proto.Error, e)
		return
	}
	if replyType != 0 {
		sess.enqueue(replyType, reply)
	}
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
// Presence.Unregister can't tell them apart; only the local map knows which socket is current.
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
	s.cfg.Presence.Unregister(ctx, sess.user, sess.device, s.cfg.Node)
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
