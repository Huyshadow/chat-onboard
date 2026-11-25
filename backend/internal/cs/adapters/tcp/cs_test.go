package tcp

import (
	"context"
	"encoding/json"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	appfanout "github.com/huydang/backend/internal/core/application/fanout"
	"github.com/huydang/backend/internal/platform/snowflake"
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
	cfg := Config{Node: "cs-1", Presence: reg, MediaURL: "http://media.test", Revocations: csredis.NewRevocations(rdb)}
	tweak(&cfg)
	ids, _ := snowflake.New(1, time.Now)
	coreCfg := corewire.Config{Node: "core-1", IDs: ids, Store: st, Redis: rdb, AuthSecret: cfg.AuthSecret,
		Fanout: appfanout.Config{Poll: 20 * time.Millisecond}}
	coreTweak(&coreCfg)
	rt := corewire.New(coreCfg)
	go rt.Run(ctx)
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

// TestSendBatchAckPush is the v2 sequence over real sockets: alice sends a batch, gets one
// ACK_BATCH with increasing server_ids, and bob (another socket on the same CS) gets each message
// as a PUSH of his queue, action_ids 1 and 2.
func TestSendBatchAckPush(t *testing.T) {
	addr := startStack(t)
	alice := dial(t, addr, "alice", "phone")
	bob := dial(t, addr, "bob", "pc")

	alice.write(proto.SendBatch, proto.SendBatchMsg{ConvID: 1, Msgs: []proto.OutgoingMsg{
		{ClientMsgID: "c-1", Body: "hi bob"}, {ClientMsgID: "c-2", Body: "again"}}})
	var ack proto.AckBatchMsg
	alice.expect(proto.AckBatch, &ack)
	if len(ack.Results) != 2 || ack.Results[0].Status != proto.StatusOK || ack.Results[1].ServerID <= ack.Results[0].ServerID {
		t.Fatalf("ack = %+v", ack)
	}
	for i, want := range []string{"hi bob", "again"} {
		var e proto.QueueEntry
		bob.expect(proto.Push, &e)
		if e.ActionID != int64(i+1) || e.Msg == nil || e.Msg.Body != want || e.Msg.Sender != "alice" || e.ServerID != ack.Results[i].ServerID {
			t.Fatalf("push %d = %+v", i, e)
		}
	}

	alice.write(proto.SendBatch, proto.SendBatchMsg{ConvID: 1, Msgs: []proto.OutgoingMsg{{ClientMsgID: "c-3"}}})
	var e proto.ErrorMsg
	alice.expect(proto.Error, &e)
	if e.Code != proto.CodeBadRequest || e.ConvID != 1 {
		t.Fatalf("error = %+v, want bad_request for conv 1", e)
	}
}

// TestHelloOlderProtocolRefused: v5 is not compatible with v1-v4 (spec D1), so an older client is
// told bad_request at HELLO instead of misreading frames.
func TestHelloOlderProtocolRefused(t *testing.T) {
	addr := startStack(t)
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	c := &client{t: t, conn: conn}
	c.write(proto.Hello, proto.HelloMsg{V: 4, User: "alice", Device: "phone"})
	var e proto.ErrorMsg
	c.expect(proto.Error, &e)
	if e.Code != proto.CodeBadRequest {
		t.Fatalf("v4 HELLO = %+v, want bad_request", e)
	}
}

// TestPongCarriesLastActionID: PONG says how far the device's queue goes, so a lost last PUSH is
// seen at the next PING.
func TestPongCarriesLastActionID(t *testing.T) {
	addr := startStack(t)
	alice := dial(t, addr, "alice", "phone")
	bob := dial(t, addr, "bob", "pc")
	alice.write(proto.SendBatch, proto.SendBatchMsg{ConvID: 1, Msgs: []proto.OutgoingMsg{{ClientMsgID: "p-1", Body: "x"}}})
	var ack proto.AckBatchMsg
	alice.expect(proto.AckBatch, &ack)
	var e proto.QueueEntry
	bob.expect(proto.Push, &e)
	bob.write(proto.Ping, struct{}{})
	var pong proto.PongMsg
	bob.expect(proto.Pong, &pong)
	if pong.LastActionID != e.ActionID {
		t.Fatalf("pong = %+v, want last_action_id %d", pong, e.ActionID)
	}
}

// TestVerifyRelays: VERIFY names a hole, PUSH_MISS brings exactly that entry.
func TestVerifyRelays(t *testing.T) {
	addr := startStack(t)
	alice := dial(t, addr, "alice", "phone")
	bob := dial(t, addr, "bob", "pc")
	alice.write(proto.SendBatch, proto.SendBatchMsg{ConvID: 1, Msgs: []proto.OutgoingMsg{{ClientMsgID: "v-1", Body: "x"}, {ClientMsgID: "v-2", Body: "y"}}})
	var ack proto.AckBatchMsg
	alice.expect(proto.AckBatch, &ack)
	var e proto.QueueEntry
	bob.expect(proto.Push, &e)
	bob.expect(proto.Push, &e)
	bob.write(proto.Verify, proto.VerifyMsg{Ranges: [][2]int64{{1, 1}}})
	var miss proto.PushMissMsg
	bob.expect(proto.PushMiss, &miss)
	if len(miss.Entries) != 1 || miss.Entries[0].ActionID != 1 || miss.Entries[0].Msg.ClientMsgID != "v-1" {
		t.Fatalf("push_miss = %+v", miss)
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
