package tcp

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"sync"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	appsession "github.com/huydang/backend/internal/cs/application/session"
	"github.com/huydang/backend/internal/platform/observability/metrics"
)

// outFrame is one frame waiting in a session's outbox.
type outFrame struct {
	typ  proto.Type
	v    any
	last bool // the writer closes the socket after this frame went out (kick, token expiry)
}

// session is one device's socket on this CS (the "bảng session trong RAM" of the artifact).
type session struct {
	conn   net.Conn
	user   string
	device string
	v      int                // protocol version from HELLO
	sid    string             // account session id from the token; "" for a token without one or auth off
	expiry *time.Timer        // fires token_expired at exp+leeway; nil when auth is off
	sends  *appsession.Bucket // SEND rate limit (ZL-M6); nil = unlimited
	frames *appsession.Bucket // frame op rate limit (RF-1), its own budget so clicks never slow SENDs
	out    chan outFrame
	done   chan struct{}
	once   sync.Once
	ctx    context.Context
	cancel context.CancelFunc

	// Cursor updates (DELIVERED, READ) waiting for this socket's flusher, coalesced to the
	// highest seq per (endpoint, conversation).
	cursors *appsession.Cursors
}

// newSession wraps an authenticated socket. The outbox is created here, before any goroutine
// can enqueue into it.
func newSession(conn net.Conn, user, device string, v int) *session {
	ctx, cancel := context.WithCancel(context.Background())
	return &session{conn: conn, user: user, device: device, v: v,
		out: make(chan outFrame, sessionQueue), done: make(chan struct{}), ctx: ctx, cancel: cancel,
		cursors: appsession.NewCursors(sessionQueue)}
}

// enqueue queues a frame without ever blocking the caller. That property is what protects
// the node: deliverLoop serves every socket on this CS, so if it could block on one slow
// phone, every other user on the node would stop receiving messages.
//
// A full outbox means the client is not reading fast enough (bad network, frozen app). We
// cut the socket: the client reconnects and SYNCs, and the messages are safe in the Log.
// Dropping the connection is cheaper and more honest than buffering without limit.
func (s *session) enqueue(typ proto.Type, v any) bool { return s.put(outFrame{typ: typ, v: v}) }

// finish queues a last ERROR and closes the socket once it has been written. A plain enqueue then
// close would race the writer and drop the frame the client needs to know why it was cut. A v1
// socket gets the code it understands.
func (s *session) finish(e proto.ErrorMsg) {
	if s.v < 2 {
		e = errorForV1(e)
	}
	s.put(outFrame{typ: proto.Error, v: e, last: true})
}

func (s *session) put(f outFrame) bool {
	select {
	case <-s.done:
		return false
	default:
	}
	select {
	case s.out <- f:
		return true
	default:
		// Backpressure used to be silent; now it is a warning and a counter (ZL-M6), because a
		// rising cs_outbox_full is the first sign of slow clients or an overloaded node.
		metrics.CSOutboxFull.Add(1)
		slog.Warn("session outbox full; cutting a client that reads too slowly", "user", s.user, "device", s.device)
		s.close()
		return false
	}
}

// writeLoop is the only goroutine that writes to the socket. A write that takes longer than
// writeTimeout means the peer's receive window is full; treat it like a dead client.
func (s *session) writeLoop() {
	for {
		select {
		case f := <-s.out:
			s.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
			if err := proto.WriteFrame(s.conn, f.typ, f.v); err != nil {
				// A frame over MaxFrame is a server bug (the SYNC lockout of audit S1 looked
				// exactly like this), not a slow client: say so instead of closing silently.
				if errors.Is(err, proto.ErrBadFrame) {
					slog.Error("frame too large for the wire; closing the socket", "type", f.typ, "user", s.user, "device", s.device)
				}
				s.close()
				return
			}
			if f.last {
				s.close()
				return
			}
		case <-s.done:
			return
		}
	}
}

// close is idempotent: reader, writer, a replacing session and shutdown may all call it.
// Closing the conn also unblocks the reader goroutine stuck in ReadFrame.
func (s *session) close() {
	s.once.Do(func() {
		close(s.done)
		s.cancel()
		if s.expiry != nil {
			s.expiry.Stop()
		}
		s.cursors.Clear()
		s.conn.Close()
	})
}
