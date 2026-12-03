// Package tcp is the Connection Server (artifact §2 node "Connection Server", §3).
//
// A CS does exactly four things: hold sockets, know who is on them, translate frames into
// core HTTP calls, and push the updates that arrive on its Redis channel (MSG_BATCH, v5). No business
// logic, no database. It is the most-replicated process in the system, because it scales
// with the number of open sockets (RAM and file descriptors), not with messages per second.
//
// Per socket there are two goroutines:
//
//	reader: ReadFrame → dispatch → (HTTP to core) → enqueue reply
//	writer: drains the session's outbox and update queue → WriteFrame
//
// Every frame to a client goes through the session (session.go), so there's a single writer per
// socket and frames never interleave. Pushed updates wait in their own queue, where the writer
// puts them in pts order and merges them into MSG_BATCH frames. The outbox is bounded: a client that can't keep up gets
// disconnected instead of eating the node's RAM (artifact §2 CS card, "Câu hỏi Staff").
package tcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"strings"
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

	// helloCoreTimeout bounds the core call behind HELLO_OK's last_client_msg_id.
	helloCoreTimeout = 2 * time.Second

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

	// Accounts is the per-account budget every device of a user shares (Ruling R4), checked after
	// the device's own bucket. nil: no account limit.
	Accounts AccountLimiter

	// ReactRate and ReactBurst are each device's REACT budget in taps (v1/4, Ruling R3), apart from
	// SEND so taps never starve messages: 0 means DefaultReactRate / DefaultReactBurst, a negative
	// ReactRate turns the limit off. ReactAccounts is the per-account window (Redis
	// rl:react:acct:{user}), checked after the device's bucket. nil: no account limit.
	ReactRate     float64
	ReactBurst    int
	ReactAccounts AccountLimiter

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

	signals *signalThrottle // REACT_SIGNAL pacing for big groups (react_signal.go)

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
	if cfg.ReactRate == 0 {
		cfg.ReactRate = appsession.DefaultReactRate
	}
	if cfg.ReactBurst <= 0 {
		cfg.ReactBurst = appsession.DefaultReactBurst
	}
	return &Server{cfg: cfg, sessions: map[sessionKey]*session{}, signals: newSignalThrottle(signalWindow, signalBigGroup, time.Now)}
}

// Limits is the per-device rate limits this CS enforces, after defaults (a negative rate means that
// pair is off). The CS logs them once at start as limit.config lines, so a change in refusals can be
// tied to a change of limits.
func (s *Server) Limits() map[string]float64 {
	return map[string]float64{
		"send_rate": s.cfg.SendRate, "send_burst": float64(s.cfg.SendBurst),
		"react_rate": s.cfg.ReactRate, "react_burst": float64(s.cfg.ReactBurst),
	}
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

// deliver turns each fan-out Envelope into frames for the sockets this node holds (edge ⑪,
// receiving side). A message becomes one Update per target, at that target's user's pts, queued
// for the next MSG_BATCH (v5). A target we don't hold (it just disconnected, or the registry was
// stale) is skipped: that device gets the update from getDifference when it comes back.
func (s *Server) deliver(env proto.Envelope) {
	if env.Receipt != nil {
		for _, t := range env.Targets {
			if sess := s.lookup(t.User, t.Device); sess != nil {
				sess.enqueue(proto.Receipt, env.Receipt)
			}
		}
		return
	}
	if env.Signal != nil {
		// A REACT_SIGNAL (v11): no pts, not in the log. The throttle decides when it leaves.
		for _, t := range env.Targets {
			if sess := s.lookup(t.User, t.Device); sess != nil {
				s.signals.offer(sess, *env.Signal, env.Members)
			}
		}
		return
	}
	if env.Update != nil {
		// A log update with no message (v1/3: my READ), at each target's own pts.
		for _, t := range env.Targets {
			if t.Pts <= 0 {
				continue
			}
			if sess := s.lookup(t.User, t.Device); sess != nil {
				u := *env.Update
				u.Pts, u.PtsCount = t.Pts, max(t.PtsCount, 1)
				sess.push(u)
			}
		}
		return
	}
	kind := env.Kind
	if kind == "" {
		kind = proto.UpdateMessage
	}
	for _, t := range env.Targets {
		if t.Pts <= 0 {
			continue // not in this user's log: nothing to push it at
		}
		if sess := s.lookup(t.User, t.Device); sess != nil {
			m := env.Msg
			sess.push(proto.Update{Pts: t.Pts, PtsCount: max(t.PtsCount, 1), Kind: kind, ConvID: m.ConvID, ServerID: m.ServerID, Message: &m})
			slog.Debug("pushed", "trace", trace.ID(env.Trace), "user", t.User, "device", t.Device, "conv", m.ConvID, "server_id", m.ServerID, "pts", t.Pts)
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
// subscribes again by itself. Every PUBLISH in between reached nobody, yet returned no error, so
// the publisher deleted its outbox row and the sockets here,
// still open, never noticed a gap. A subscription confirmation after the first one is the only
// trace of that; on it we hang up every socket, and each client reconnects and calls
// getDifference, which finds the updates in its pts log.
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
		hello.User == "" || hello.Device == "" || hello.Pts < 0 {
		refuseHello(conn, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "bad HELLO"})
		return
	}
	claims, refusal := s.authenticated(ctx, hello)
	if refusal != nil {
		refuseHello(conn, *refusal)
		return
	}
	helloOK, serverPts, err := s.helloOK(ctx, hello)
	if err != nil {
		// No core could say which ids this device already used (F3): a client that lost its DB
		// would mint them again. Refuse; the client reconnects with backoff.
		slog.Warn("HELLO refused: no core answered /hello", "user", hello.User, "device", hello.Device, "err", err)
		refuseHello(conn, proto.ErrorMsg{Code: proto.CodeRetry, Message: "try again"})
		return
	}

	// HELLO_OK goes into the outbox FIRST, before the writer starts (ZL-M6, audit C3). Once add()
	// has run, deliver can queue a push for this device (a fan-out that read the registry an
	// instant earlier), and a client that requires HELLO_OK as the first frame would drop the
	// connection if a MSG_BATCH beat it. The writer only starts after HELLO_OK is queued, and it
	// cannot take a push before its first select, so HELLO_OK is always written first.
	// The push dedupe starts at the client's pts, but never above the server's: a client ahead of
	// a server that lost state (it will get too_far and take the server's pts) would otherwise have
	// every push up to its stale pts dropped as "already seen".
	sess := newSession(conn, hello.User, hello.Device, hello.V, min(hello.Pts, serverPts))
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
	}
	if s.cfg.ReactRate > 0 {
		sess.reacts = appsession.NewBucket(s.cfg.ReactRate, s.cfg.ReactBurst, time.Now)
	}
	sess.enqueue(proto.HelloOK, helloOK)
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
		slog.Warn("registry register failed; this device gets its updates from getDifference", "err", err)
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

// refuseHello answers a refused HELLO with one ERROR and lets the caller hang up.
func refuseHello(conn net.Conn, e proto.ErrorMsg) {
	conn.SetWriteDeadline(time.Now().Add(writeTimeout))
	proto.WriteFrame(conn, proto.Error, e)
}

// helloOK builds the HELLO_OK for an accepted HELLO (v5, spec §10 F3): this node, the media base,
// the server clock, and the highest client_msg_id the server accepted from this device, which
// only a core knows. It also returns the user's current pts on the server. An error means no core
// answered: the caller refuses the HELLO with retry rather than hide that it does not know.
func (s *Server) helloOK(ctx context.Context, hello proto.HelloMsg) (proto.HelloOKMsg, int64, error) {
	var dev proto.DeviceStateMsg
	cctx, cancel := context.WithTimeout(ctx, helloCoreTimeout)
	defer cancel()
	if err := s.cfg.Core.Call(trace.With(cctx, trace.New()), hello.User, hello.Device, "/hello", &struct{}{}, &dev); err != nil {
		return proto.HelloOKMsg{}, 0, err
	}
	return proto.HelloOKMsg{Node: s.cfg.Node, Media: s.cfg.MediaURL, ServerTS: time.Now().UnixMilli(),
		LastClientMsgID: dev.LastClientMsgID}, dev.Pts, nil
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
		s.cfg.Presence.Refresh(ctx, sess.user, sess.device, s.cfg.Node)
		sess.enqueue(proto.Pong, struct{}{})
	case proto.Read:
		s.queueRead(ctx, sess, body)
	case proto.Delivered:
		s.queueDelivered(ctx, sess, body)
	case proto.Deliver, proto.Sync, proto.SyncResult, proto.Inbox, proto.InboxResult:
		// Reserved numbers since v5: catch-up is getDifference over HTTP, pushes are MSG_BATCH.
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: typ.String() + " was removed in protocol v5"})
	case proto.SendBatch:
		s.sendBatch(ctx, sess, body)
	case proto.Send, proto.Ack:
		// Reserved numbers since v6: messages go in SEND_BATCH, answered by ACK_BATCH.
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: typ.String() + " was removed in protocol v6"})
	case proto.React:
		s.reactBatch(ctx, sess, body)
	case proto.ReactAdd, proto.ReactClear, proto.ReactAck, proto.ReactReject, proto.Event, proto.EventSync, proto.EventSyncResult:
		// Reserved numbers since v8 (v1/4): taps go in REACT batches, the state comes as `react` updates.
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: typ.String() + " was removed in protocol v8"})
	case proto.ReactRead, proto.ReactSignal:
		// REACT_READ is reserved since v10 (the cross-device reaction read is gone); REACT_SIGNAL is S to C only.
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: typ.String() + " is not a client frame in protocol v11"})
	case proto.Reacts, proto.ReactsResult:
		// Reserved numbers since v9 (v1/5): the catalogue is HTTP only.
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: typ.String() + " was removed in protocol v9"})
	default:
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "unknown frame " + typ.String()})
	}
}

// queueRead and queueDelivered hand a READ or DELIVERED to the socket's cursor flusher instead of
// calling the core on the reader goroutine. Found by `chat sim` at 1000 users: relayed in line, a
// busy group member's DELIVERED and READ calls sat in front of its SENDs, and "✓ sent" p99 reached
// 600ms while the core answered SENDs in 5ms. The core max-merges both, so only the highest up_to
// per (kind, conversation) is kept and sent; SENDs stay in order on the reader goroutine. Distinct
// cursor keys have the same pending budget as the outbox; overflow closes the socket so arbitrary
// conversation IDs cannot grow a queue while a core is slow.
func (s *Server) queueRead(ctx context.Context, sess *session, body []byte) {
	var in proto.ReadMsg
	if err := json.Unmarshal(body, &in); err != nil {
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "bad payload"})
		return
	}
	s.queueCursor(ctx, sess, "/read", in.ConvID, in.UpTo)
}

// queueDelivered queues every chat of one DELIVERED (v1/3: all chats in one frame, at most
// proto.MaxDeliveredItems; a bigger or empty one is bad_request and nothing is queued).
func (s *Server) queueDelivered(ctx context.Context, sess *session, body []byte) {
	var in proto.DeliveredMsg
	if err := json.Unmarshal(body, &in); err != nil || len(in.Items) == 0 || len(in.Items) > proto.MaxDeliveredItems {
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "bad payload"})
		return
	}
	for _, it := range in.Items {
		if !s.queueCursor(ctx, sess, "/delivered", it.ConvID, it.UpTo) {
			return
		}
	}
}

// queueCursor adds one cursor to the flusher, starting it if idle. false: the socket was cut.
func (s *Server) queueCursor(ctx context.Context, sess *session, path string, conv, upTo int64) bool {
	dead := func() bool { return ctx.Err() != nil || sess.ctx.Err() != nil }
	switch sess.cursors.Add(appsession.CursorKey{Path: path, Conv: conv}, upTo, dead) {
	case appsession.CursorFull:
		slog.Warn("session cursor queue full; cutting a client", "user", sess.user, "device", sess.device)
		sess.close()
		return false
	case appsession.CursorStart:
		go s.flushCursors(ctx, sess)
	}
	return true
}

// flushCursors sends the waiting cursor updates, one core call at a time per socket (so one
// device can't fan out into many concurrent calls), until none is left. Every waiting DELIVERED
// goes in one /delivered call per 50 chats (v1/3); each READ is its own /read call, answered to
// the device with READ_ACK (never dropped, F5). A failure answers with a ref-less ERROR.
func (s *Server) flushCursors(ctx context.Context, sess *session) {
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(sess.ctx, cancel)
	defer stop()
	defer cancel()
	dead := func() bool { return ctx.Err() != nil || sess.ctx.Err() != nil }
	fail := func(err error) {
		e := proto.ErrorMsg{Code: proto.CodeRetry}
		var ce *corehttp.CallError
		if errors.As(err, &ce) {
			e.Code = ce.Code
		}
		sess.enqueue(proto.Error, e)
	}
	for {
		batch := sess.cursors.Take(dead)
		if batch == nil {
			return
		}
		var delivered []proto.DeliveredItem
		var reads []proto.ReadMsg
		for k, up := range batch {
			if k.Path == "/read" {
				reads = append(reads, proto.ReadMsg{ConvID: k.Conv, UpTo: up})
			} else {
				delivered = append(delivered, proto.DeliveredItem{ConvID: k.Conv, UpTo: up})
			}
		}
		for len(delivered) > 0 && !dead() {
			n := min(len(delivered), proto.MaxDeliveredItems)
			msg := proto.DeliveredMsg{Items: delivered[:n]}
			delivered = delivered[n:]
			if err := s.cfg.Core.Call(trace.With(ctx, trace.New()), sess.user, sess.device, "/delivered", &msg, nil); err != nil {
				fail(err)
			}
		}
		for _, msg := range reads {
			if dead() {
				break
			}
			var ack proto.ReadAckMsg
			if err := s.cfg.Core.Call(trace.With(ctx, trace.New()), sess.user, sess.device, "/read", &msg, &ack); err != nil {
				fail(err)
				continue
			}
			ack.ConvID = msg.ConvID
			sess.enqueueReadAck(ack)
		}
	}
}

// finalBatchCodes are the core's whole-batch refusals that resending cannot change: every item of
// the batch is answered rejected with that code. Any other failure is a retry of the whole batch.
var finalBatchCodes = map[string]bool{proto.CodeBadRequest: true, proto.CodeForbidden: true,
	proto.CodeNotAllowed: true, proto.CodeUserDisabled: true, proto.CodeDeviceRevoked: true}

// sendBatch relays one SEND_BATCH (v6, spec §6.1) to a core and answers with an ACK_BATCH, always
// (never an ERROR with a ref, unless the payload is not even JSON). Before any core call it spends
// the batch's messages from the device's bucket, then from the account's window (Ruling R4): over
// either → the whole batch is answered rate_limited with retry_after_ms and nothing reaches a core.
// The client resends the same batch, same ids, in order. It runs on the reader goroutine, so one
// device's batches reach the core in the order it sent them.
func (s *Server) sendBatch(ctx context.Context, sess *session, body []byte) {
	start := time.Now()
	ctx = trace.With(ctx, trace.New()) // ZL-M7 A19: every client request starts a trace here
	var in proto.SendBatchMsg
	if err := json.Unmarshal(body, &in); err != nil {
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "bad payload"})
		return
	}
	n := len(in.Items)
	slog.Debug("send_batch", "trace", trace.ID(trace.From(ctx)), "user", sess.user, "device", sess.device, "conv", in.ConvID, "n", n)
	if n == 0 || n > proto.MaxBatchMsgs {
		sess.enqueueAckBatch(rejectAll(in, proto.CodeBadRequest))
		return
	}
	if sess.sends != nil {
		if ok, wait := sess.sends.TakeN(n); !ok {
			s.rateLimited(sess, in.ConvID, wait)
			return
		}
	}
	if s.cfg.Accounts != nil {
		if ok, wait := s.cfg.Accounts.Take(ctx, sess.user, n); !ok {
			s.rateLimited(sess, in.ConvID, wait)
			return
		}
	}
	var reply proto.AckBatchMsg
	if err := s.cfg.Core.Call(ctx, sess.user, sess.device, "/send_batch", &in, &reply); err != nil {
		var ce *corehttp.CallError
		if errors.As(err, &ce) && finalBatchCodes[ce.Code] {
			sess.enqueueAckBatch(rejectAll(in, ce.Code))
		} else {
			sess.enqueueAckBatch(proto.AckBatchMsg{ConvID: in.ConvID, Status: proto.BatchRetry})
		}
		return
	}
	reply.ConvID = in.ConvID
	sess.enqueueAckBatch(reply)
	metrics.AckLatency.Observe(time.Since(start)) // ZL-M7 A13: the SLI `chat slo` reads
}

// reactBatch relays one REACT (v11) to a core and answers with a REACT_ACK_BATCH, always. The CS
// bounds the batch by frame size; the core limits log rows per message. Before any core call it spends the
// batch's ops from the device's react bucket, then from the account's react window (Ruling R3). When
// either is over, the batch is NOT answered here: it is forwarded to the core with over_budget_ms set,
// and the core answers RATE_LIMITED unless every op is already known (a resend of an applied batch whose
// ACK was lost gets its first answer, never RATE_LIMITED: dedupe runs before the rate limit). If the core
// cannot be reached while over budget, the CS answers RATE_LIMITED itself (nothing was decided, the
// client resends the same batch). Like a SEND it runs on the reader goroutine, so one device's batches
// reach the core in the order it sent them. The ACK is a control frame (never dropped for SYNC_NEEDED).
//
// Observability: every answer counts in react_acks by status and in react_ack_ms (read → ACK queued); a
// RATE_LIMITED also counts in react_rate_limited by who limited (device bucket, account window, or the
// core itself), and in rate_limited as before, which `chat slo` reads. Each batch also leaves one
// react.batch line (logReactBatch) keyed by the trace id the core gets in the traceparent header.
func (s *Server) reactBatch(ctx context.Context, sess *session, body []byte) {
	start := time.Now()
	ctx = trace.With(ctx, trace.New())
	var in proto.ReactBatchMsg
	if err := json.Unmarshal(body, &in); err != nil {
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "bad payload"})
		return
	}
	n := len(in.Ops)
	if n == 0 {
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "REACT without ops"})
		return
	}
	in.OverBudgetMs = 0 // only the CS sets it
	var over time.Duration
	bucket := "core" // who limits a RATE_LIMITED answer: the bucket that was over, else the core itself
	if sess.reacts != nil {
		if ok, wait := sess.reacts.TakeN(n); !ok {
			over, bucket = wait, "device"
		}
	}
	if over == 0 && s.cfg.ReactAccounts != nil {
		if ok, wait := s.cfg.ReactAccounts.Take(ctx, sess.user, n); !ok {
			over, bucket = wait, "account"
		}
	}
	var coreMs int64
	// answered is the one exit of a batch that got a verdict: the counters, then the summary line.
	// retryAfter is the wait the ACK carries; limitedBy is who limited it ("" when nobody did).
	answered := func(status string, retryAfter int64, limitedBy string) {
		metrics.ReactAcks.Add(status, 1)
		metrics.ReactAckLatency.Observe(time.Since(start))
		logReactBatch(ctx, in, status, limitedBy, retryAfter, coreMs, time.Since(start))
	}
	if over > 0 {
		in.OverBudgetMs = max(1, over.Milliseconds())
	}
	var reply proto.ReactAckBatchMsg
	callStart := time.Now()
	err := s.cfg.Core.Call(ctx, sess.user, sess.device, "/react_batch", &in, &reply)
	coreMs = time.Since(callStart).Milliseconds()
	if err != nil {
		var ce *corehttp.CallError
		switch {
		case over > 0:
			s.reactRateLimited(sess, in, over)
			metrics.ReactRateLimited.Add(bucket, 1)
			answered(proto.ReactStatusRateLimited, max(1, over.Milliseconds()), bucket)
		case errors.As(err, &ce) && finalBatchCodes[ce.Code]:
			sess.enqueue(proto.Error, proto.ErrorMsg{Code: ce.Code})
			answered("error", 0, "")
		default:
			sess.enqueueReactAck(proto.ReactAckBatchMsg{Conv: in.Conv, IDs: reactOpIDs(in), Status: proto.ReactStatusRetry})
			answered(proto.ReactStatusRetry, 0, "")
		}
		return
	}
	limitedBy := ""
	if reply.Status == proto.ReactStatusRateLimited {
		metrics.RateLimited.Add(1)
		metrics.ReactRateLimited.Add(bucket, 1)
		limitedBy = bucket
	}
	reply.Conv = in.Conv
	if reply.IDs == nil {
		reply.IDs = reactOpIDs(in)
	}
	sess.enqueueReactAck(reply)
	answered(reply.Status, reply.RetryAfterMs, limitedBy)
}

// maxLoggedOps bounds the ops a react.batch line lists: a tap storm is one line, not a page.
const maxLoggedOps = 20

// logReactBatch writes the react.batch summary line of one REACT: the keys are fixed because Loki queries
// and the observation collector parse them. trace_id is the id the core received in the traceparent header,
// so `grep <trace-id>` finds this line and the core's react.applied for the same batch. A batch that was
// not OK (RATE_LIMITED, RETRY, error) is info; an OK one is debug (CHAT_LOG=debug). It names ops by
// client_react_id only: no user, no emoji, no text. over_budget_ms is the wait the CS forwarded to the core
// (0 when the batch was within both buckets): >0 means the CS found the batch over budget and the core's
// RATE_LIMITED, if any, answers that.
func logReactBatch(ctx context.Context, in proto.ReactBatchMsg, status, bucket string, retryAfterMs, coreMs int64, total time.Duration) {
	level := slog.LevelDebug
	if status != proto.ReactStatusOK {
		level = slog.LevelInfo
	}
	ids := reactOpIDs(in)
	if len(ids) > maxLoggedOps {
		ids = append(ids[:maxLoggedOps:maxLoggedOps], fmt.Sprintf("+%d", len(in.Ops)-maxLoggedOps))
	}
	slog.Log(ctx, level, "react.batch", "trace_id", trace.ID(trace.From(ctx)), "conv", in.Conv,
		"ops", strings.Join(ids, ","), "batch_n", len(in.Ops), "status", status, "bucket", bucket,
		"retry_after_ms", retryAfterMs, "core_ms", coreMs, "total_ms", total.Milliseconds(),
		"over_budget_ms", in.OverBudgetMs)
}

// reactRateLimited answers a whole REACT RATE_LIMITED from the CS (the core could not be asked).
func (s *Server) reactRateLimited(sess *session, in proto.ReactBatchMsg, wait time.Duration) {
	metrics.RateLimited.Add(1)
	sess.enqueueReactAck(proto.ReactAckBatchMsg{Conv: in.Conv, IDs: reactOpIDs(in),
		Status: proto.ReactStatusRateLimited, RetryAfterMs: max(1, wait.Milliseconds())})
}

func reactOpIDs(in proto.ReactBatchMsg) []string {
	ids := make([]string, len(in.Ops))
	for i, op := range in.Ops {
		ids[i] = op.ClientReactID
	}
	return ids
}

// rateLimited answers a whole SEND_BATCH rate_limited (ZL-M6 WP10, v1/2 Ruling R4).
func (s *Server) rateLimited(sess *session, conv int64, wait time.Duration) {
	metrics.RateLimited.Add(1)
	sess.enqueueAckBatch(proto.AckBatchMsg{ConvID: conv, Status: proto.BatchRateLimit, RetryAfterMs: max(1, wait.Milliseconds())})
}

// rejectAll answers every item of a batch rejected with code: a final whole-batch refusal.
func rejectAll(in proto.SendBatchMsg, code string) proto.AckBatchMsg {
	out := proto.AckBatchMsg{ConvID: in.ConvID, Items: make([]proto.AckItem, len(in.Items))}
	for i, it := range in.Items {
		out.Items[i] = proto.AckItem{ClientMsgID: it.ClientMsgID, Status: proto.AckRejected, Code: code}
	}
	return out
}

// relay decodes the frame into req, calls the core, and enqueues the reply (or an ERROR).
// A reply type of 0 means "no reply on success".
func (s *Server) relay(ctx context.Context, sess *session, path string, req any, body []byte, replyType proto.Type, reply any) {
	ctx = trace.With(ctx, trace.New()) // ZL-M7 A19: every client request starts a trace here
	if err := json.Unmarshal(body, req); err != nil {
		sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Message: "bad payload"})
		return
	}
	if err := s.cfg.Core.Call(ctx, sess.user, sess.device, path, req, reply); err != nil {
		e := proto.ErrorMsg{Code: proto.CodeRetry}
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
// socket, otherwise pushes could go to a dead connection.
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
