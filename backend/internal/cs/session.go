package cs

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"sync"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/observability/metrics"
)

// outFrame is one frame waiting in a session's outbox.
type outFrame struct {
	typ proto.Type
	v   any
}

// session is one device's socket on this CS (the "bảng session trong RAM" of the artifact).
type session struct {
	conn   net.Conn
	user   string
	device string
	v      int     // protocol version from HELLO
	sends  *bucket // SEND rate limit (ZL-M6); nil = unlimited
	out    chan outFrame
	done   chan struct{}
	once   sync.Once
	ctx    context.Context
	cancel context.CancelFunc

	// Cursor updates (DELIVERED, READ) waiting for this socket's flusher, coalesced to the
	// highest seq per (endpoint, conversation); flushing is true while its goroutine runs.
	curMu    sync.Mutex
	cursors  map[cursorKey]int64
	flushing bool
}

// cursorKey names one coalescing slot: a DELIVERED or a READ for one conversation.
type cursorKey struct {
	path string
	conv int64
}

// newSession wraps an authenticated socket. The outbox is created here, before any goroutine
// can enqueue into it.
func newSession(conn net.Conn, user, device string, v int) *session {
	ctx, cancel := context.WithCancel(context.Background())
	return &session{conn: conn, user: user, device: device, v: v,
		out: make(chan outFrame, sessionQueue), done: make(chan struct{}), ctx: ctx, cancel: cancel}
}

// enqueue queues a frame without ever blocking the caller. That property is what protects
// the node: deliverLoop serves every socket on this CS, so if it could block on one slow
// phone, every other user on the node would stop receiving messages.
//
// A full outbox means the client is not reading fast enough (bad network, frozen app). We
// cut the socket: the client reconnects and SYNCs, and the messages are safe in the Log.
// Dropping the connection is cheaper and more honest than buffering without limit.
func (s *session) enqueue(typ proto.Type, v any) bool {
	select {
	case <-s.done:
		return false
	default:
	}
	select {
	case s.out <- outFrame{typ, v}:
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
		s.curMu.Lock()
		s.cursors = nil
		s.curMu.Unlock()
		s.conn.Close()
	})
}
