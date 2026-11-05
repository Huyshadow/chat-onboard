package cs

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
)

// TestCursorQueueIsBounded: a slow cursor flusher must not let distinct conversation IDs
// accumulate without limit, bypassing the SEND rate limit and the bounded socket outbox.
func TestCursorQueueIsBounded(t *testing.T) {
	conn, peer := net.Pipe()
	defer peer.Close()
	sess := newSession(conn, "alice", "phone", 3)
	defer sess.close()
	sess.flushing = true // The existing flusher is waiting on a core call.
	srv := New(Config{})
	for conv := int64(1); conv <= 20_000; conv++ {
		body, err := json.Marshal(proto.ReadMsg{ConvID: conv, UpToSeq: 1})
		if err != nil {
			t.Fatal(err)
		}
		srv.queueCursor(context.Background(), sess, "/read", body)
	}
	if got := len(sess.cursors); got > sessionQueue {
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
	sess := newSession(conn, "alice", "phone", 3)
	defer sess.close()
	sess.flushing = true
	sess.cursors = make(map[cursorKey]int64)
	for conv := int64(1); conv <= sessionQueue; conv++ {
		sess.cursors[cursorKey{path: "/read", conv: conv}] = 1
	}
	srv := New(Config{})
	srv.queueCursor(context.Background(), sess, "/read", []byte(`{"conv_id":1,"up_to_seq":99}`))
	if got := sess.cursors[cursorKey{path: "/read", conv: 1}]; got != 99 {
		t.Fatalf("coalesced cursor = %d, want 99", got)
	}
	select {
	case <-sess.done:
		t.Fatal("coalescing an existing cursor at capacity closed the session")
	default:
	}
}

type cursorSecurityTransport func(*http.Request) (*http.Response, error)

func (f cursorSecurityTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// TestClosedSessionDoesNotFlushCursors: disconnecting must discard pending cursor work rather
// than spending core calls on a session that can no longer consume replies.
func TestClosedSessionDoesNotFlushCursors(t *testing.T) {
	conn, peer := net.Pipe()
	defer peer.Close()
	sess := newSession(conn, "alice", "phone", 3)
	sess.cursors = map[cursorKey]int64{{path: "/read", conv: 1}: 1}
	sess.close()
	srv := New(Config{Cores: []string{"http://core.invalid"}})
	calls := 0
	srv.http = &http.Client{Transport: cursorSecurityTransport(func(*http.Request) (*http.Response, error) {
		calls++
		return &http.Response{StatusCode: http.StatusNoContent, Body: io.NopCloser(strings.NewReader(""))}, nil
	})}
	srv.flushCursors(context.Background(), sess)
	if calls != 0 {
		t.Fatalf("closed session made %d core cursor calls", calls)
	}
}

func TestDisconnectCancelsInFlightCursor(t *testing.T) {
	conn, peer := net.Pipe()
	defer peer.Close()
	sess := newSession(conn, "alice", "phone", 3)
	defer sess.close()
	srv := New(Config{Cores: []string{"http://core.invalid"}})
	started := make(chan struct{})
	finished := make(chan struct{})
	srv.http = &http.Client{Transport: cursorSecurityTransport(func(r *http.Request) (*http.Response, error) {
		close(started)
		<-r.Context().Done()
		return nil, r.Context().Err()
	})}
	sess.cursors = map[cursorKey]int64{{path: "/read", conv: 1}: 1}
	sess.flushing = true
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
