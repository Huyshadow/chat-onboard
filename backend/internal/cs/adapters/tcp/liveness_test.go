package tcp

import (
	"context"
	"encoding/json"
	"github.com/huydang/backend/internal/contract/presence"
	redisadapter "github.com/huydang/backend/internal/core/adapters/redis"
	"net"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/cs/adapters/corehttp"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/testenv"
)

// TestCatchupErrorHasConvNoRef (ZL-M6, audit C1): a failed EVENT_SYNC must name its conversation,
// so the client can clear its one-catch-up-in-flight flag, and must NOT carry a ref: a client
// reads a ref'd ERROR as "this SEND failed".
func TestCatchupErrorHasConvNoRef(t *testing.T) {
	bob := dial(t, startStack(t), "bob", "pc")
	bob.write(proto.EventSync, proto.EventSyncMsg{ConvID: 3})
	var e proto.ErrorMsg
	bob.expect(proto.Error, &e)
	if e.Code != proto.CodeForbidden || e.ConvID != 3 || e.Ref != "" {
		t.Fatalf("ERROR = %+v, want forbidden, conv_id 3, no ref", e)
	}
}

// TestHelloOKIsFirstFrame (ZL-M6, audit C3): a push for this device may be published the
// instant the session is added, before the CS answered HELLO. It must still reach the client
// AFTER HELLO_OK, or a strict client drops the connection. A publisher hammers bob/pc's channel
// while bob dials again and again.
func TestHelloOKIsFirstFrame(t *testing.T) {
	s := startStackFull(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	env, _ := json.Marshal(proto.Envelope{Targets: []proto.Target{{User: "bob", Device: "pc", Pts: 1, PtsCount: 1}},
		Msg: proto.Message{ConvID: 1, ServerID: 1, Body: "early"}})
	go func() {
		for ctx.Err() == nil {
			s.rdb.Publish(ctx, presence.DeliveryChannel(s.rdb.Options().DB, "cs-1"), env)
		}
	}()
	for i := range 50 {
		conn, err := net.Dial("tcp", s.addr)
		if err != nil {
			t.Fatal(err)
		}
		proto.WriteFrame(conn, proto.Hello, proto.HelloMsg{V: proto.ProtocolVersion, User: "bob", Device: "pc"})
		conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		typ, body, err := proto.ReadFrame(conn)
		conn.Close()
		if err != nil || typ != proto.HelloOK {
			t.Fatalf("dial %d: first frame %v %s (%v), want HELLO_OK", i, typ, body, err)
		}
	}
}

// TestResubscribeClosesSessions (ZL-M6, audit C2): Redis drops the CS's pub/sub connection and
// go-redis quietly subscribes again. Whatever was published in between is gone and nobody knows,
// so the CS hangs up every socket; clients reconnect and getDifference what they missed.
func TestResubscribeClosesSessions(t *testing.T) {
	s := startStackFull(t)
	bob := dial(t, s.addr, "bob", "pc")
	bob.none(200 * time.Millisecond) // startup alone must not close anything
	if err := s.rdb.Do(context.Background(), "CLIENT", "KILL", "TYPE", "pubsub").Err(); err != nil {
		t.Fatal(err)
	}
	bob.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		if _, _, err := proto.ReadFrame(bob.conn); err != nil {
			if ne, ok := err.(net.Error); ok && ne.Timeout() {
				t.Fatal("socket still open 5s after the delivery channel was re-subscribed")
			}
			return
		}
	}
}

// TestCSShutdownCleansRegistry (ZL-M6, audit shutdown (c)): Serve used to return before its
// sockets' cleanups ran, and the caller then closed Redis under them, so devices stayed
// "connected to cs-1" in the registry for up to 30s after cs-1 was gone. When Serve returns,
// every entry it owned must be gone.
func TestCSShutdownCleansRegistry(t *testing.T) {
	ctx := context.Background()
	s := startStackFull(t)
	srvCtx, stop := context.WithCancel(ctx)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := New(Config{Node: "cs-1", Core: corehttp.New(corehttp.Config{Cores: []string{"http://unused"}}), Presence: s.reg,
		Subscriber: csredis.NewSubscriber(s.rdb, "cs-1"), MediaURL: "http://media.test"})
	served := make(chan error, 1)
	go func() { served <- srv.Serve(srvCtx, ln) }()
	dial(t, ln.Addr().String(), "bob", "pc")
	testenv.Eventually(t, 3*time.Second, "bob registered", func() bool {
		got, _ := redisadapter.NewPresence(s.rdb).Lookup(ctx, "bob")
		return len(got) == 1
	})
	stop()
	if err := <-served; err != nil {
		t.Fatal(err)
	}
	if got, _ := redisadapter.NewPresence(s.rdb).Lookup(ctx, "bob"); len(got) != 0 {
		t.Fatalf("after Serve returned the registry still has %+v", got)
	}
}

// TestShutdownWithHelloInFlight (ZL-M6 review): a socket whose HELLO was still being read when
// shutdown began was added after closeAll, so nothing closed it; its PINGs kept it alive and
// Serve, waiting for every socket's cleanup, never returned. It must return promptly.
func TestShutdownWithHelloInFlight(t *testing.T) {
	s := startStackFull(t)
	srvCtx, stop := context.WithCancel(context.Background())
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := New(Config{Node: "cs-1", Core: corehttp.New(corehttp.Config{Cores: []string{"http://unused"}}), Presence: s.reg,
		Subscriber: csredis.NewSubscriber(s.rdb, "cs-1")})
	served := make(chan error, 1)
	go func() { served <- srv.Serve(srvCtx, ln) }()
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	time.Sleep(100 * time.Millisecond) // accepted, now blocked reading HELLO
	stop()
	time.Sleep(100 * time.Millisecond) // closeAll has run
	proto.WriteFrame(conn, proto.Hello, proto.HelloMsg{V: proto.ProtocolVersion, User: "bob", Device: "pc"})
	select {
	case <-served:
	case <-time.After(3 * time.Second):
		t.Fatal("Serve did not return: a session that said HELLO during shutdown kept it waiting")
	}
}
