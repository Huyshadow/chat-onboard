package tcp

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	redisadapter "github.com/huydang/backend/internal/core/adapters/redis"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"net"
	"net/http"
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
	core string // the core's base URL; GET /history and /difference are served there too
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
	mux := http.NewServeMux()
	mux.Handle("/", rt.Handler())
	dh := corewire.NewDifference(corewire.DifferenceConfig{Store: st, Redis: rdb, AuthSecret: cfg.AuthSecret})
	mux.Handle("/difference", dh)
	mux.Handle("/history", dh)
	core := httptest.NewServer(mux)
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
	return stack{addr: ln.Addr().String(), core: core.URL, reg: reg, st: st, rdb: rdb}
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

// sendOne sends one message to conv as a SEND_BATCH of one and returns its verdict (v6).
func (c *client) sendOne(conv int64, it proto.SendItem) proto.AckItem {
	c.t.Helper()
	c.write(proto.SendBatch, proto.SendBatchMsg{ConvID: conv, Items: []proto.SendItem{it}})
	var a proto.AckBatchMsg
	c.expect(proto.AckBatch, &a)
	if a.Status != "" || len(a.Items) != 1 {
		c.t.Fatalf("ACK_BATCH %+v, want one verdict", a)
	}
	return a.Items[0]
}

// TestSendAckDeliver is the whole artifact §4 sequence over real sockets: alice SENDs, gets
// an ACK with seq 1, and bob (another socket on the same CS) gets it pushed in a MSG_BATCH.
func TestSendAckDeliver(t *testing.T) {
	addr := startStack(t)
	alice := dial(t, addr, "alice", "phone")
	bob := dial(t, addr, "bob", "pc")

	ack := alice.sendOne(1, proto.SendItem{ClientMsgID: "c-1", Body: "hi bob"})
	if ack.ServerID != 1 || ack.ClientMsgID != "c-1" || ack.Status != proto.AckOK {
		t.Fatalf("ack = %+v", ack)
	}
	got := bob.readUpdates(1, 3*time.Second)
	if len(got) != 1 || got[0].Message == nil || got[0].Message.ServerID != 1 || got[0].Message.Body != "hi bob" || got[0].Message.Sender != "alice" {
		t.Fatalf("pushed = %+v", got)
	}

	// A malformed message is the core's 400: the CS answers it as that item rejected bad_request.
	if e := alice.sendOne(1, proto.SendItem{ClientMsgID: "c-2", Body: ""}); e.Status != proto.AckRejected || e.Code != proto.CodeBadRequest || e.ClientMsgID != "c-2" {
		t.Fatalf("verdict = %+v, want rejected bad_request for c-2", e)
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

// history reads GET /history?conv_id= on the stack's core as user (newest page, oldest first).
func (s stack) history(t *testing.T, user string, conv int64) proto.HistoryResult {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("%s/history?conv_id=%d", s.core, conv), nil)
	req.Header.Set(proto.HeaderUser, user)
	req.Header.Set(proto.HeaderDevice, "any")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var page proto.HistoryResult
	if resp.StatusCode != http.StatusOK || json.NewDecoder(resp.Body).Decode(&page) != nil {
		t.Fatalf("history: HTTP %d", resp.StatusCode)
	}
	return page
}
