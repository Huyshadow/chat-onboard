package tcp

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	"github.com/huydang/backend/internal/cs/adapters/corehttp"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/testenv"
)

// readUpdates reads frames until want updates arrived (or wait passed with nothing new) and returns
// every update in arrival order; other frame types are skipped.
func (c *client) readUpdates(want int, wait time.Duration) []proto.Update {
	c.t.Helper()
	var out []proto.Update
	for len(out) < want {
		c.conn.SetReadDeadline(time.Now().Add(wait))
		typ, body, err := proto.ReadFrame(c.conn)
		if err != nil {
			break
		}
		if typ != proto.MsgBatch {
			continue
		}
		var b proto.MsgBatchMsg
		if err := json.Unmarshal(body, &b); err != nil {
			c.t.Fatal(err)
		}
		out = append(out, b.Updates...)
	}
	return out
}

// dialPts is dial with the client's pts in HELLO; it returns HELLO_OK too.
func dialPts(t *testing.T, addr, user, device string, pts int64) (*client, proto.HelloOKMsg) {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	c := &client{t: t, conn: conn}
	c.write(proto.Hello, proto.HelloMsg{V: proto.ProtocolVersion, User: user, Device: device, Pts: pts})
	var ok proto.HelloOKMsg
	c.expect(proto.HelloOK, &ok)
	return c, ok
}

// TestAckCarriesPts (spec §6.1): the ACK carries the sender's own update (pts, pts_count = 1), and
// the receiver gets the message as a MSG_BATCH update at ITS pts. A duplicate SEND gets the same
// pts back.
func TestAckCarriesPts(t *testing.T) {
	addr := startStack(t)
	alice := dial(t, addr, "alice", "phone")
	bob := dial(t, addr, "bob", "pc")

	for i, cmid := range []string{"p-1", "p-2"} {
		ack := alice.sendOne(1, proto.SendItem{ClientMsgID: cmid, Body: "hi"})
		if ack.Pts != int64(i+1) || ack.PtsCount != 1 || ack.ServerID != int64(i+1) {
			t.Fatalf("ack %d = %+v, want pts %d count 1", i, ack, i+1)
		}
	}
	got := bob.readUpdates(2, 3*time.Second)
	if len(got) != 2 || got[0].Pts != 1 || got[1].Pts != 2 || got[0].Kind != proto.UpdateMessage ||
		got[0].Message == nil || got[0].Message.Body != "hi" || got[0].ConvID != 1 || got[0].ServerID != 1 {
		t.Fatalf("bob updates = %+v, want message updates at pts 1, 2", got)
	}

	dup := alice.sendOne(1, proto.SendItem{ClientMsgID: "p-1", Body: "hi"})
	if dup.Status != proto.AckDup || dup.Pts != 1 || dup.PtsCount != 1 || dup.ServerID != 1 {
		t.Fatalf("duplicate ack = %+v, want the original pts 1", dup)
	}
}

// TestOldFramesRejected: DELIVER, SYNC, SYNC_RESULT, INBOX and INBOX_RESULT are reserved numbers
// since v5; a client that sends one gets ERROR bad_request and the socket stays usable.
func TestOldFramesRejected(t *testing.T) {
	addr := startStack(t)
	bob := dial(t, addr, "bob", "pc")
	for _, typ := range []proto.Type{proto.Sync, proto.Inbox, proto.Deliver, proto.SyncResult, proto.InboxResult} {
		bob.write(typ, map[string]any{"conv_id": 1})
		var e proto.ErrorMsg
		bob.expect(proto.Error, &e)
		if e.Code != proto.CodeBadRequest || e.Ref != "" {
			t.Fatalf("%v answered %+v, want bad_request", typ, e)
		}
	}
	bob.write(proto.Ping, struct{}{})
	bob.expect(proto.Pong, &struct{}{})
}

// TestHelloV10IsRejected checks the version gate before auth or a core call.
func TestHelloV10IsRejected(t *testing.T) {
	server := New(Config{AuthSecret: []byte("test-only")})
	conn, peer := net.Pipe()
	t.Cleanup(func() { conn.Close() })
	go server.handle(context.Background(), peer)
	c := &client{t: t, conn: conn}
	c.write(proto.Hello, proto.HelloMsg{V: 10, User: "alice", Device: "phone"})
	var e proto.ErrorMsg
	c.expect(proto.Error, &e)
	if e.Code != proto.CodeBadRequest {
		t.Fatalf("v10 HELLO = %+v, want bad_request", e)
	}
}

// TestHelloVersionRange: only the current protocol version is spoken; adjacent versions are refused with bad_request.
func TestHelloVersionRange(t *testing.T) {
	addr := startStack(t)
	for _, v := range []int{proto.ProtocolVersion - 1, proto.ProtocolVersion + 1} {
		conn, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		c := &client{t: t, conn: conn}
		c.write(proto.Hello, proto.HelloMsg{V: v, User: "alice", Device: "phone"})
		var e proto.ErrorMsg
		c.expect(proto.Error, &e)
		if e.Code != proto.CodeBadRequest {
			t.Fatalf("v%d: %+v, want bad_request", v, e)
		}
		conn.Close()
	}
}

// TestHelloOKCarriesClock (spec §10 F3): HELLO_OK carries the server time and the last
// client_msg_id the server accepted from THIS device, so a client that lost its DB never mints an
// id it already used.
func TestHelloOKCarriesClock(t *testing.T) {
	addr := startStack(t)
	before := time.Now().UnixMilli()
	alice, ok := dialPts(t, addr, "alice", "phone", 0)
	if ok.ServerTS < before-1000 || ok.ServerTS > time.Now().UnixMilli()+1000 {
		t.Fatalf("server_ts = %d, want about now (%d)", ok.ServerTS, before)
	}
	if ok.LastClientMsgID != "" {
		t.Fatalf("last_client_msg_id = %q before any send", ok.LastClientMsgID)
	}
	for _, cmid := range []string{"id-1", "id-2"} {
		alice.sendOne(1, proto.SendItem{ClientMsgID: cmid, Body: "x"})
	}
	_, again := dialPts(t, addr, "alice", "phone", 2)
	if again.LastClientMsgID != "id-2" {
		t.Fatalf("last_client_msg_id = %q, want id-2", again.LastClientMsgID)
	}
	_, other := dialPts(t, addr, "alice", "laptop", 0)
	if other.LastClientMsgID != "" {
		t.Fatalf("laptop got phone's id %q", other.LastClientMsgID)
	}
}

// TestIDReusedOnOtherConv (spec §10 F3): a client_msg_id already accepted in conv 1 and sent again
// for conv 2, or again in conv 1 with another body, is refused with ERROR id_reused (with the
// ref), never ACKed as "sent". The same id with the same body is a retry: ACKed.
func TestIDReusedOnOtherConv(t *testing.T) {
	addr := startStack(t)
	alice := dial(t, addr, "alice", "phone")
	if a := alice.sendOne(1, proto.SendItem{ClientMsgID: "same", Body: "x"}); a.Status != proto.AckOK {
		t.Fatalf("first = %+v, want ok", a)
	}
	if e := alice.sendOne(2, proto.SendItem{ClientMsgID: "same", Body: "y"}); e.Status != proto.AckRejected || e.Code != proto.CodeIDReused || e.ClientMsgID != "same" {
		t.Fatalf("verdict = %+v, want rejected id_reused for same", e)
	}
	if e := alice.sendOne(1, proto.SendItem{ClientMsgID: "same", Body: "other text"}); e.Status != proto.AckRejected || e.Code != proto.CodeIDReused {
		t.Fatalf("same conv, other body: %+v, want rejected id_reused", e)
	}
	if a := alice.sendOne(1, proto.SendItem{ClientMsgID: "same", Body: "x"}); a.Status != proto.AckDup {
		t.Fatalf("identical retry = %+v, want dup", a)
	}
}

// TestHelloOKHighestID (spec §10 F3): last_client_msg_id is the device's HIGHEST accepted id, not
// its most recent: "id-9" sent after "id-10" leaves "id-10" (numeric order), and "b-2" sent before
// "a-1" leaves "b-2".
func TestHelloOKHighestID(t *testing.T) {
	addr := startStack(t)
	alice := dial(t, addr, "alice", "phone")
	for _, cmid := range []string{"b-2", "a-1"} {
		alice.sendOne(1, proto.SendItem{ClientMsgID: cmid, Body: "x"})
	}
	if _, ok := dialPts(t, addr, "alice", "phone", 2); ok.LastClientMsgID != "b-2" {
		t.Fatalf("last_client_msg_id = %q, want the highest, b-2 (a-1 is the most recent)", ok.LastClientMsgID)
	}
	laptop := dial(t, addr, "alice", "laptop")
	for _, cmid := range []string{"10", "9"} {
		laptop.sendOne(1, proto.SendItem{ClientMsgID: cmid, Body: "x"})
	}
	if _, ok := dialPts(t, addr, "alice", "laptop", 0); ok.LastClientMsgID != "10" {
		t.Fatalf("last_client_msg_id = %q, want 10 (a number, not the byte-wise highest 9)", ok.LastClientMsgID)
	}
}

// TestHelloPtsAheadOfServer (fix A): bob's HELLO says pts 500 but the server's log for him is at 1
// (the server lost state; his getDifference will answer too_far and he takes the server's pts).
// The CS must not trust 500: his next update, pts 2, is pushed, not dropped as "already seen".
func TestHelloPtsAheadOfServer(t *testing.T) {
	addr := startStack(t)
	alice := dial(t, addr, "alice", "phone")
	alice.sendOne(1, proto.SendItem{ClientMsgID: "a-1", Body: "one"})
	bob, _ := dialPts(t, addr, "bob", "pc", 500)
	alice.sendOne(1, proto.SendItem{ClientMsgID: "a-2", Body: "two"})
	got := bob.readUpdates(1, 3*time.Second)
	if len(got) != 1 || got[0].Pts != 2 || got[0].Message == nil || got[0].Message.Body != "two" {
		t.Fatalf("bob (HELLO pts 500, server pts 1) got %+v, want the update at pts 2", got)
	}
}

// TestHelloRefusedWithoutCore (spec §10 F3): when no core can say which ids this device already
// used, the HELLO is refused with a retryable ERROR, not answered with a HELLO_OK that silently
// lacks last_client_msg_id.
func TestHelloRefusedWithoutCore(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cfg := Config{Node: "cs-1", Presence: fakePresence{}, Subscriber: fakeSubscriber{},
		Core: corehttp.New(corehttp.Config{Cores: []string{"http://127.0.0.1:1"}})}
	go New(cfg).Serve(ctx, ln)
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	c := &client{t: t, conn: conn}
	t.Cleanup(func() { conn.Close() })
	c.write(proto.Hello, proto.HelloMsg{V: proto.ProtocolVersion, User: "alice", Device: "phone"})
	var e proto.ErrorMsg
	c.expect(proto.Error, &e)
	if e.Code != proto.CodeRetry || e.Ref != "" {
		t.Fatalf("HELLO with no core = %+v, want ERROR retry", e)
	}
}

// cluster is n cores and one CS on one Postgres and Redis.
type cluster struct {
	addr  string
	st    *postgres.Pool
	cores []*corewire.Core
	urls  []string
	own   []*appchat.OwnershipManager
}

// startCluster runs len(tweaks) cores (each Config changed by its tweak) behind one CS.
func startCluster(t *testing.T, tweaks ...func(*corewire.Config)) cluster {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	rdb := testenv.Redis(t)
	var cl cluster
	cl.st = st
	for i, tweak := range tweaks {
		var h http.Handler
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { h.ServeHTTP(w, r) }))
		node := fmt.Sprintf("core-%d", i+1)
		seq := appchat.NewSequencer(postgres.NewMessages(st))
		leases := corewire.RedisLeases(rdb, node, srv.URL, seq.Forget)
		cfg := corewire.Config{Node: node, Addr: srv.URL, Store: st, Seq: seq, Leases: leases, Redis: rdb}
		tweak(&cfg)
		core := corewire.New(cfg)
		h = core.Handler()
		t.Cleanup(func() { srv.Close(); core.Wait() })
		cl.cores = append(cl.cores, core)
		cl.urls = append(cl.urls, srv.URL)
		cl.own = append(cl.own, leases)
	}
	cfg := Config{Node: "cs-1", Presence: csredis.NewPresence(rdb), MediaURL: "http://media.test",
		Core: corehttp.New(corehttp.Config{Cores: cl.urls}), Subscriber: csredis.NewSubscriber(rdb, "cs-1"), SendRate: -1}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go New(cfg).Serve(ctx, ln)
	cl.addr = ln.Addr().String()
	return cl
}

func noTweak(*corewire.Config) {}

// TestTwoCoresTwoConvsInOrder (spec §10 F1): conv 1 is sequenced on core-1 and conv 2 on core-2,
// and both write into bob's one pts log at the same time. Their fan-outs reach the CS in any
// order; the CS's reorder buffer still hands bob every update exactly once, in pts order, with no
// gap, so his client never needs a getDifference.
func TestTwoCoresTwoConvsInOrder(t *testing.T) {
	ctx := context.Background()
	cl := startCluster(t, noTweak, noTweak)
	if _, ok, err := cl.own[0].TryAcquire(ctx, conversation.PartitionOf(1)); err != nil || !ok {
		t.Fatalf("core-1 takes conv 1's partition: %v %v", ok, err)
	}
	if _, ok, err := cl.own[1].TryAcquire(ctx, conversation.PartitionOf(2)); err != nil || !ok {
		t.Fatalf("core-2 takes conv 2's partition: %v %v", ok, err)
	}
	bob, _ := dialPts(t, cl.addr, "bob", "pc", 0)
	alice := dial(t, cl.addr, "alice", "phone")
	carol := dial(t, cl.addr, "carol", "phone")

	const n = 40
	var wg sync.WaitGroup
	for _, s := range []struct {
		c    *client
		conv int64
	}{{alice, 1}, {carol, 2}} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range n {
				proto.WriteFrame(s.c.conn, proto.SendBatch, proto.SendBatchMsg{ConvID: s.conv, Items: []proto.SendItem{{ClientMsgID: fmt.Sprintf("%d-%d", s.conv, i), Body: "x"}}})
			}
		}()
	}
	wg.Wait()
	got := bob.readUpdates(2*n, 3*time.Second)
	if len(got) != 2*n {
		t.Fatalf("bob got %d updates, want %d", len(got), 2*n)
	}
	convs := map[int64]int{}
	for i, u := range got {
		if u.Pts != int64(i+1) {
			t.Fatalf("update %d has pts %d (conv %d): want 1..%d in order with no gap", i, u.Pts, u.ConvID, 2*n)
		}
		convs[u.ConvID]++
	}
	if convs[1] != n || convs[2] != n {
		t.Fatalf("per conv = %v, want %d each", convs, n)
	}
	bob.none(400 * time.Millisecond)
}

// TestCoreKilledAfterCommitDeliveredOnce (spec §10 G8):
//   - core-1 commits and ACKs but dies before its fan-out (SkipFanout): core-2's outbox sweeper
//     finds the row, re-reads bob's pts from user_updates and delivers it.
//   - core-2 fans out but dies before deleting its outbox row (DoneOutbox does nothing): the
//     sweeper claims the row and delivers the same update ONE more time (it deletes the row by its
//     lease token afterwards), and the CS drops that copy by pts.
//
// Either way bob sees each update exactly once.
func TestCoreKilledAfterCommitDeliveredOnce(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cl := startCluster(t,
		func(c *corewire.Config) { c.SkipFanout = true },
		func(c *corewire.Config) {
			c.DoneOutbox = func(context.Context, int64, int64, string, int64) error { return nil }
		})
	if _, ok, err := cl.own[0].TryAcquire(ctx, conversation.PartitionOf(1)); err != nil || !ok {
		t.Fatal("core-1 takes conv 1's partition")
	}
	if _, ok, err := cl.own[1].TryAcquire(ctx, conversation.PartitionOf(2)); err != nil || !ok {
		t.Fatal("core-2 takes conv 2's partition")
	}
	bob, _ := dialPts(t, cl.addr, "bob", "pc", 0)
	alice := dial(t, cl.addr, "alice", "phone")

	alice.sendOne(1, proto.SendItem{ClientMsgID: "lost-fanout", Body: "a"})
	alice.sendOne(2, proto.SendItem{ClientMsgID: "kept-row", Body: "b"})

	go corewire.NewSweeper(cl.st, cl.cores[1].Fanout(), appdelivery.StaleAfter).Run(ctx)

	got := bob.readUpdates(2, 3*time.Second)
	if len(got) != 2 {
		t.Fatalf("bob got %+v, want both updates", got)
	}
	seen := map[int64]int{}
	for _, u := range got {
		seen[u.Pts]++
	}
	if seen[1] != 1 || seen[2] != 1 {
		t.Fatalf("bob's updates by pts = %v, want pts 1 and 2 once each", seen)
	}
	// The sweeper's one redelivery of conv 2's row (its first delete was "lost") reaches the CS and
	// is dropped there: still nothing new for bob.
	if more := bob.readUpdates(1, 1500*time.Millisecond); len(more) != 0 {
		t.Fatalf("redelivered update reached bob: %+v", more)
	}
}
