package tcp

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/huydang/backend/internal/cs/adapters/corehttp"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/testenv"
)

// helloCore is a stub core that only answers the CS's POST /hello (a device that never sent
// anything, at pts 0): enough for HELLO_OK, which needs a core since v5 (spec §10 F3).
func helloCore(t *testing.T) string {
	t.Helper()
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/hello" {
			http.NotFound(w, r)
			return
		}
		w.Write([]byte(`{"pts":0}`))
	}))
	t.Cleanup(core.Close)
	return core.URL
}

// bareServer is a CS whose core only answers /hello: enough for HELLO, readiness and the session
// gauge.
func bareServer(t *testing.T, node string) (*Server, net.Listener, context.CancelFunc) {
	t.Helper()
	rdb := testenv.Redis(t)
	srv := New(Config{Node: node, Core: corehttp.New(corehttp.Config{Cores: []string{helloCore(t)}}), Presence: csredis.NewPresence(rdb),
		Subscriber: csredis.NewSubscriber(rdb, node), MediaURL: "http://media.test"})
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
	srv := New(Config{Node: "cs-ready", Core: corehttp.New(corehttp.Config{}), Presence: csredis.NewPresence(rdb),
		Subscriber: csredis.NewSubscriber(rdb, "cs-ready")})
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
