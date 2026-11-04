package cs

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/registry"
	"github.com/huydang/backend/internal/testenv"
)

// bareServer is a CS with no core behind it: enough for HELLO, readiness and the session gauge.
func bareServer(t *testing.T, node string) (*Server, net.Listener, context.CancelFunc) {
	t.Helper()
	rdb := testenv.Redis(t)
	srv := New(Config{Node: node, Registry: registry.New(rdb), Redis: rdb, MediaURL: "http://media.test"})
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go srv.Serve(ctx, ln)
	return srv, ln, cancel
}

// TestSubscribedTracksTheDeliveryChannel: /readyz must not say ready while the CS cannot receive
// fan-out. Subscribed is an error before Serve has subscribed and after the channel is torn
// down, and nil only in between; a CS that accepted sockets but listened to nothing would ACK
// every send and deliver none.
func TestSubscribedTracksTheDeliveryChannel(t *testing.T) {
	rdb := testenv.Redis(t)
	srv := New(Config{Node: "cs-ready", Registry: registry.New(rdb), Redis: rdb})
	if srv.Subscribed() == nil {
		t.Fatal("Subscribed = nil before Serve ever ran")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go srv.Serve(ctx, ln)
	testenv.Eventually(t, 3*time.Second, "Subscribed to become nil", func() bool { return srv.Subscribed() == nil })
	cancel()
	testenv.Eventually(t, 3*time.Second, "Subscribed to fail after shutdown", func() bool { return srv.Subscribed() != nil })
}

// TestSessionsCountsLiveSockets: the cs_sessions gauge is how an operator sees a CS drain or a
// reconnect storm. It must follow sockets opening and closing, one per device.
func TestSessionsCountsLiveSockets(t *testing.T) {
	srv, ln, _ := bareServer(t, "cs-1")
	if srv.Sessions() != 0 {
		t.Fatalf("Sessions = %d on a fresh CS", srv.Sessions())
	}
	a := dial(t, ln.Addr().String(), "alice", "phone")
	dial(t, ln.Addr().String(), "alice", "laptop")
	testenv.Eventually(t, 3*time.Second, "2 sessions", func() bool { return srv.Sessions() == 2 })
	a.conn.Close()
	testenv.Eventually(t, 3*time.Second, "1 session after a close", func() bool { return srv.Sessions() == 1 })
}

// TestCallErrorCarriesTheCoreCode: a core refusal must surface as "core: <code>", the code the
// session turns into the client's ERROR, and keep out_of_order's expected dev_seq. A reply
// without a code is treated as retryable, never as success.
func TestCallErrorCarriesTheCoreCode(t *testing.T) {
	resp := &http.Response{StatusCode: 409, Body: io.NopCloser(strings.NewReader(`{"code":"out_of_order","expect":7}`))}
	err := decodeResponse(resp, nil)
	var ce *callError
	if !errors.As(err, &ce) || ce.code != proto.CodeOutOfOrder || ce.expect != 7 {
		t.Fatalf("err = %#v, want out_of_order expecting 7", err)
	}
	if err.Error() != "core: out_of_order" {
		t.Fatalf("Error() = %q", err.Error())
	}
	resp = &http.Response{StatusCode: 502, Body: io.NopCloser(strings.NewReader(`not json`))}
	if err := decodeResponse(resp, nil); err == nil || err.Error() != "core: "+proto.CodeRetry {
		t.Fatalf("codeless failure = %v, want core: retry", err)
	}
}
