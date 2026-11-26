package tcp

import (
	"context"
	"encoding/json"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	redisadapter "github.com/huydang/backend/internal/core/adapters/redis"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"net"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/cs/adapters/corehttp"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/testenv"
	"github.com/redis/go-redis/v9"
)

// startStack runs one core and one CS on loopback and returns the CS address.
func startStack(t *testing.T) string {
	addr, _ := startStackWithRegistry(t)
	return addr
}

// startStackWithRegistry is startStack that also returns the registry, for tests that
// inspect what the CS recorded.
func startStackWithRegistry(t *testing.T) (string, *csredis.Presence) {
	t.Helper()
	s := startStackFull(t)
	return s.addr, s.reg
}

// stack is one core + one CS with the handles tests poke at directly.
type stack struct {
	addr string
	reg  *csredis.Presence
	st   *postgres.Pool
	rdb  *redis.Client
}

// startStackFull runs one core and one CS and returns every handle.
func startStackFull(t *testing.T) stack {
	t.Helper()
	return startStackWith(t, func(*Config) {})
}

// startStackWith is startStackFull with the CS Config changed by tweak.
func startStackWith(t *testing.T, tweak func(*Config)) stack {
	t.Helper()
	return startStackCore(t, tweak, func(*corewire.Config) {})
}

// startStackCore is startStackWith with the core's Config changed by coreTweak too.
func startStackCore(t *testing.T, tweak func(*Config), coreTweak func(*corewire.Config)) stack {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	rdb := testenv.Redis(t)
	reg := csredis.NewPresence(rdb)
	seq := appchat.NewSequencer(postgres.NewMessages(st))
	leases := corewire.RedisLeases(rdb, "core-1", "http://unused", seq.Forget)
	leases.Tick(ctx)
	cfg := Config{Node: "cs-1", Presence: reg, MediaURL: "http://media.test", Revocations: csredis.NewRevocations(rdb)}
	tweak(&cfg)
	coreCfg := corewire.Config{Node: "core-1", Addr: "http://unused", Store: st, Seq: seq,
		Leases: leases, Redis: rdb, AuthSecret: cfg.AuthSecret}
	coreTweak(&coreCfg)
	rt := corewire.New(coreCfg)
	core := httptest.NewServer(rt.Handler())
	t.Cleanup(core.Close)
	cfg.Core = corehttp.New(corehttp.Config{Cores: []string{core.URL}, AuthSecret: cfg.AuthSecret})
	cfg.Subscriber = csredis.NewSubscriber(rdb, cfg.Node)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	if wrapListener != nil {
		ln = wrapListener(ln)
	}
	srv := New(cfg)
	go srv.Serve(ctx, ln)
	return stack{addr: ln.Addr().String(), reg: reg, st: st, rdb: rdb}
}

// wrapListener, when a test sets it, wraps the CS listener (the TLS test puts TLS around it).
var wrapListener func(net.Listener) net.Listener

// client is a bare-bones test client: dial, HELLO, then read/write frames by hand.
type client struct {
	t    *testing.T
	conn net.Conn
}

// dial connects with the current protocol version and completes the HELLO handshake.
func dial(t *testing.T, addr, user, device string) *client {
	t.Helper()
	return dialV(t, addr, user, device, proto.ProtocolVersion)
}

// dialV is dial speaking protocol version v, for tests of old clients.
func dialV(t *testing.T, addr, user, device string, v int) *client {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	c := &client{t: t, conn: conn}
	c.write(proto.Hello, proto.HelloMsg{V: v, User: user, Device: device})
	var ok proto.HelloOKMsg
	c.expect(proto.HelloOK, &ok)
	// ZL-M3: HELLO_OK also says where the media service is, so the client never needs it configured.
	if ok.Node != "cs-1" || ok.Media != "http://media.test" {
		t.Fatalf("HELLO_OK = %+v, want node cs-1 and media http://media.test", ok)
	}
	return c
}

// none asserts no frame arrives within wait.
func (c *client) none(wait time.Duration) {
	c.t.Helper()
	c.conn.SetReadDeadline(time.Now().Add(wait))
	if typ, body, err := proto.ReadFrame(c.conn); err == nil {
		c.t.Fatalf("unexpected %v %s", typ, body)
	}
}

// write sends one frame.
func (c *client) write(typ proto.Type, v any) {
	c.t.Helper()
	if err := proto.WriteFrame(c.conn, typ, v); err != nil {
		c.t.Fatal(err)
	}
}

// expect reads the next frame and fails unless it has the wanted type.
func (c *client) expect(want proto.Type, out any) {
	c.t.Helper()
	c.conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	typ, body, err := proto.ReadFrame(c.conn)
	if err != nil {
		c.t.Fatalf("waiting for %v: %v", want, err)
	}
	if typ != want {
		c.t.Fatalf("got %v %s, want %v", typ, body, want)
	}
	json.Unmarshal(body, out)
}

// TestSendAckDeliver is the whole artifact §4 sequence over real sockets: alice SENDs, gets
// an ACK with seq 1, and bob (another socket on the same CS) gets a DELIVER for seq 1.
func TestSendAckDeliver(t *testing.T) {
	addr := startStack(t)
	alice := dial(t, addr, "alice", "phone")
	bob := dial(t, addr, "bob", "pc")

	alice.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "c-1", Body: "hi bob"})
	var ack proto.AckMsg
	alice.expect(proto.Ack, &ack)
	if ack.ServerID != 1 || ack.ClientMsgID != "c-1" {
		t.Fatalf("ack = %+v", ack)
	}
	var msg proto.Message
	bob.expect(proto.Deliver, &msg)
	if msg.ServerID != 1 || msg.Body != "hi bob" || msg.Sender != "alice" {
		t.Fatalf("deliver = %+v", msg)
	}

	alice.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "c-2", Body: ""})
	var e proto.ErrorMsg
	alice.expect(proto.Error, &e)
	if e.Code != proto.CodeBadRequest || e.Ref != "c-2" {
		t.Fatalf("error = %+v, want bad_request for c-2", e)
	}
}

// TestBadFrameClosesConnection: a zero-length header is garbage, and after garbage we can't
// find the next frame boundary, so the CS must hang up.
func TestBadFrameClosesConnection(t *testing.T) {
	addr := startStack(t)
	c := dial(t, addr, "alice", "phone")
	c.conn.Write([]byte{0, 0, 0, 0})
	c.conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, _, err := proto.ReadFrame(c.conn); err == nil {
		t.Fatal("connection still open after a bad frame")
	} else if ne, ok := err.(net.Error); ok && ne.Timeout() {
		t.Fatal("CS did not close the connection (read timed out)")
	}
}

// TestReconnectKeepsRegistryEntry (review finding #2): the same device reconnects to the same
// CS. add() closes the old socket, and the old goroutine's cleanup must NOT unregister the
// device, because the entry (user, device → this node) now belongs to the new socket.
func TestReconnectKeepsRegistryEntry(t *testing.T) {
	s := startStackFull(t)
	addr := s.addr
	for i := range 20 {
		dial(t, addr, "bob", "pc")
		time.Sleep(20 * time.Millisecond)
		got, err := redisadapter.NewPresence(s.rdb).Lookup(context.Background(), "bob")
		if err != nil {
			t.Fatal(err)
		}
		if len(got) != 1 {
			t.Fatalf("round %d: registry = %+v, want bob/pc present", i, got)
		}
	}
}
