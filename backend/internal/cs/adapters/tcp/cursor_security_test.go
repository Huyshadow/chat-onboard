package tcp

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/cs/adapters/corehttp"
	appsession "github.com/huydang/backend/internal/cs/application/session"
)

// TestCursorQueueIsBounded: a slow cursor flusher must not let distinct conversation IDs
// accumulate without limit, bypassing the SEND rate limit and the bounded socket outbox.
func TestCursorQueueIsBounded(t *testing.T) {
	conn, peer := net.Pipe()
	defer peer.Close()
	sess := newSession(conn, "alice", "phone", proto.ProtocolVersion, 0)
	defer sess.close()
	busyFlusher(sess, "/read", 0) // The existing flusher is waiting on a core call.
	srv := New(Config{})
	for conv := int64(1); conv <= 20_000; conv++ {
		body, err := json.Marshal(proto.ReadMsg{ConvID: conv, UpToSeq: 1})
		if err != nil {
			t.Fatal(err)
		}
		srv.queueCursor(context.Background(), sess, "/read", body)
	}
	if got := sess.cursors.Len(); got > sessionQueue {
		t.Fatalf("queued %d distinct cursors while the flusher was blocked; socket budget is %d", got, sessionQueue)
	}
	select {
	case <-sess.done:
	default:
		t.Fatal("cursor overflow did not close the session")
	}
}

func TestCursorQueueCoalescesAtCapacity(t *testing.T) {
	conn, peer := net.Pipe()
	defer peer.Close()
	sess := newSession(conn, "alice", "phone", proto.ProtocolVersion, 0)
	defer sess.close()
	busyFlusher(sess, "/read", 1) // The existing flusher is waiting on a core call.
	for conv := int64(2); conv <= sessionQueue; conv++ {
		sess.cursors.Add(appsession.CursorKey{Path: "/read", Conv: conv}, 1, neverDead)
	}
	srv := New(Config{})
	srv.queueCursor(context.Background(), sess, "/read", []byte(`{"conv_id":1,"up_to_seq":99}`))
	if got, _ := sess.cursors.Pending(appsession.CursorKey{Path: "/read", Conv: 1}); got != 99 {
		t.Fatalf("coalesced cursor = %d, want 99", got)
	}
	select {
	case <-sess.done:
		t.Fatal("coalescing an existing cursor at capacity closed the session")
	default:
	}
}

// busyFlusher stands in for a flusher that is waiting on a core call: the first Add marks one as
// running without starting it, so the queue fills the way it does behind a slow core.
func busyFlusher(sess *session, path string, conv int64) {
	sess.cursors.Add(appsession.CursorKey{Path: path, Conv: conv}, 1, neverDead)
}

// neverDead is the "session is over" check for tests that queue by hand: the session never is.
func neverDead() bool { return false }

type cursorSecurityTransport func(*http.Request) (*http.Response, error)

func (f cursorSecurityTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// TestClosedSessionDoesNotFlushCursors: disconnecting must discard pending cursor work rather
// than spending core calls on a session that can no longer consume replies.
func TestClosedSessionDoesNotFlushCursors(t *testing.T) {
	conn, peer := net.Pipe()
	defer peer.Close()
	sess := newSession(conn, "alice", "phone", proto.ProtocolVersion, 0)
	sess.cursors.Add(appsession.CursorKey{Path: "/read", Conv: 1}, 1, neverDead)
	sess.close()
	calls := 0
	srv := New(Config{Core: corehttp.New(corehttp.Config{Cores: []string{"http://core.invalid"}, HTTP: &http.Client{Transport: cursorSecurityTransport(func(*http.Request) (*http.Response, error) {
		calls++
		return &http.Response{StatusCode: http.StatusNoContent, Body: io.NopCloser(strings.NewReader(""))}, nil
	})}})})
	srv.flushCursors(context.Background(), sess)
	if calls != 0 {
		t.Fatalf("closed session made %d core cursor calls", calls)
	}
}

func TestDisconnectCancelsInFlightCursor(t *testing.T) {
	conn, peer := net.Pipe()
	defer peer.Close()
	sess := newSession(conn, "alice", "phone", proto.ProtocolVersion, 0)
	defer sess.close()
	started := make(chan struct{})
	finished := make(chan struct{})
	srv := New(Config{Core: corehttp.New(corehttp.Config{Cores: []string{"http://core.invalid"}, HTTP: &http.Client{Transport: cursorSecurityTransport(func(r *http.Request) (*http.Response, error) {
		close(started)
		<-r.Context().Done()
		return nil, r.Context().Err()
	})}})})
	sess.cursors.Add(appsession.CursorKey{Path: "/read", Conv: 1}, 1, neverDead) // the first Add marks the flusher as running
	go func() {
		srv.flushCursors(context.Background(), sess)
		close(finished)
	}()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("cursor call did not start")
	}
	sess.close()
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("disconnect did not cancel the in-flight cursor call")
	}
}
