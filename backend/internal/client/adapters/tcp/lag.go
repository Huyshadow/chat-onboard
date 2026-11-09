package tcp

import (
	"net"
	"time"
)

// lagWriter simulates a slow mobile network on localhost (zcli --lag 60ms). Every outgoing
// frame is held for `lag` before it reaches the socket.
//
// Why it exists: on loopback a round trip is ~0.1ms, so one-message-at-a-time and pipelining
// look equally fast. With 60ms of lag, one-at-a-time pays 60ms per message, while a window of
// 8 pays it roughly once per 8. That's the whole argument for pipelining, made visible.
//
// Frames are queued FIFO and each is due `lag` after it was written, so they leave in exactly
// the order they were written: a lag simulator that reorders frames would break the protocol,
// not just slow it down.
type lagWriter struct {
	conn net.Conn
	lag  time.Duration
	q    chan lagged
	done chan struct{} // closed by stop (the session ended)
	dead chan struct{} // closed by loop when a socket write failed
}

// lagged is one frame waiting for its departure time.
type lagged struct {
	due time.Time
	b   []byte
}

// newLagWriter starts the sender goroutine. Call stop when the connection ends.
func newLagWriter(conn net.Conn, lag time.Duration) *lagWriter {
	w := &lagWriter{conn: conn, lag: lag, q: make(chan lagged, 1024),
		done: make(chan struct{}), dead: make(chan struct{})}
	go w.loop()
	return w
}

// Write copies the frame (the caller may reuse its buffer) and queues it. It never touches the
// socket itself, so a caller holding a lock is never stuck behind the simulated delay.
//
// It also never blocks on a dead sender: once loop has stopped because the socket failed,
// nothing drains the queue, and a full queue would block Write forever while the caller holds
// the client mutex. The session's cleanup needs that mutex, so it deadlocked (finding #5).
func (w *lagWriter) Write(p []byte) (int, error) {
	f := lagged{due: time.Now().Add(w.lag), b: append([]byte(nil), p...)}
	select {
	case w.q <- f:
		return len(p), nil
	case <-w.done:
		return 0, net.ErrClosed
	case <-w.dead:
		return 0, net.ErrClosed
	}
}

// loop sends each frame when it is due. A write error closes the socket: the stream may now
// hold half a frame, and the read loop failing is what triggers a clean reconnect.
func (w *lagWriter) loop() {
	for {
		select {
		case f := <-w.q:
			time.Sleep(time.Until(f.due))
			w.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
			if _, err := w.conn.Write(f.b); err != nil {
				w.conn.Close()
				close(w.dead)
				return
			}
		case <-w.done:
			return
		}
	}
}

// stop ends the sender goroutine; queued frames are dropped with the connection.
func (w *lagWriter) stop() { close(w.done) }
