package chat_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/presence"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	"github.com/huydang/backend/internal/domain/conversation"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
)

// env is one or more cores sharing one Postgres and one Redis, like the real demo.
type env struct {
	st  *postgres.Pool
	rdb *redis.Client
	reg *csredis.Presence
}

// newEnv resets the databases and returns shared handles.
func newEnv(t *testing.T) *env {
	t.Helper()
	st, err := postgres.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	rdb := testenv.Redis(t)
	return &env{st: st, rdb: rdb, reg: csredis.NewPresence(rdb)}
}

// startCore runs a full core (router + sequencer + leases + fan-out) on an httptest server.
// The handler is wired after the server starts because the leases need the server's URL.
func (e *env) startCore(t *testing.T, node string) (*httptest.Server, *appchat.OwnershipManager) {
	t.Helper()
	srv, leases, _ := e.startCoreWith(t, node, false)
	return srv, leases
}

// startCoreWith is startCore with the chaos switch and access to the Router.
func (e *env) startCoreWith(t *testing.T, node string, skipFanout bool) (*httptest.Server, *appchat.OwnershipManager, *corewire.Core) {
	t.Helper()
	return e.startCoreConf(t, node, func(c *corewire.Config) { c.SkipFanout = skipFanout })
}

// startCoreConf is startCore with any corewire.Config field changed by tweak before the Router is built.
func (e *env) startCoreConf(t *testing.T, node string, tweak func(*corewire.Config)) (*httptest.Server, *appchat.OwnershipManager, *corewire.Core) {
	t.Helper()
	var h http.Handler
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { h.ServeHTTP(w, r) }))
	seq := appchat.NewSequencer(postgres.NewMessages(e.st))
	leases := corewire.RedisLeases(e.rdb, node, srv.URL, seq.Forget)
	cfg := corewire.Config{Node: node, Addr: srv.URL, Store: e.st, Seq: seq, Leases: leases,
		Redis: e.rdb}
	tweak(&cfg)
	rt := corewire.New(cfg)
	h = rt.Handler()
	t.Cleanup(func() { srv.Close(); rt.Wait() })
	return srv, leases, rt
}

// history reads GET /history?conv_id= (newest page, oldest first) as user, the way a client
// catches up since v5, and returns the status and the page.
func (e *env) history(t *testing.T, user string, conv int64) (int, proto.HistoryResult) {
	t.Helper()
	h := corewire.NewDifference(corewire.DifferenceConfig{Store: e.st, Redis: e.rdb})
	req := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/history?conv_id=%d", conv), nil)
	req.Header.Set(httpchat.HeaderUser, user)
	req.Header.Set(httpchat.HeaderDevice, "any")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var page proto.HistoryResult
	if rec.Code == http.StatusOK {
		must(t, json.Unmarshal(rec.Body.Bytes(), &page))
	}
	return rec.Code, page
}

// readCursor is user's read cursor in conv as the core keeps it in Redis (read:{user}:conv;
// 0 when never set). The inbox pointers are gone since v1/1 (review M3); this cursor is not.
func (e *env) readCursor(t *testing.T, user string, conv int64) int64 {
	t.Helper()
	v, err := e.rdb.Get(context.Background(), fmt.Sprintf("read:{%s}:%d", user, conv)).Int64()
	if errors.Is(err, redis.Nil) {
		return 0
	}
	must(t, err)
	return v
}

// post calls a core endpoint as (user, device) and decodes the JSON answer into out.
func post(t *testing.T, base, path, user, device string, in, out any) int {
	t.Helper()
	body, _ := json.Marshal(in)
	req, _ := http.NewRequest(http.MethodPost, base+path, bytes.NewReader(body))
	req.Header.Set(httpchat.HeaderUser, user)
	req.Header.Set(httpchat.HeaderDevice, device)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if out != nil && resp.StatusCode < 300 {
		json.NewDecoder(resp.Body).Decode(out)
	}
	return resp.StatusCode
}

// TestNonMemberIsForbidden: carol is not in conv 1 and must not be able to write or read it.
func TestNonMemberIsForbidden(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	if code := post(t, srv.URL, "/send", "carol", "pc", proto.SendMsg{ConvID: 1, ClientMsgID: "x", Body: "hi"}, nil); code != http.StatusForbidden {
		t.Fatalf("send status = %d, want 403", code)
	}
	if code, _ := e.history(t, "carol", 1); code != http.StatusForbidden {
		t.Fatalf("history status = %d, want 403", code)
	}
}

// TestSendDeliverSyncInbox walks one message through the whole core: ACK (with alice's pts), one
// envelope to bob's CS carrying bob's pts (and again for alice's retry), history, and bob's
// unread count.
func TestSendDeliverSyncInbox(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	must(t, e.reg.Register(ctx, "bob", "pc", "cs-9"))
	sub := e.rdb.Subscribe(ctx, presence.DeliveryChannel(e.rdb.Options().DB, "cs-9"))
	defer sub.Close()
	if _, err := sub.Receive(ctx); err != nil {
		t.Fatal(err)
	}

	send := proto.SendMsg{ConvID: 1, ClientMsgID: "c-1", Body: "ok tối gặp"}
	var ack1, ack2 proto.AckMsg
	if code := post(t, srv.URL, "/send", "alice", "phone", send, &ack1); code != http.StatusOK {
		t.Fatalf("send status = %d", code)
	}
	post(t, srv.URL, "/send", "alice", "phone", send, &ack2)
	if ack1.ServerID != 1 || ack2.ServerID != 1 || ack1.ServerMsgID != ack2.ServerMsgID ||
		ack1.Pts != 1 || ack1.PtsCount != 1 || ack2.Pts != 1 {
		t.Fatalf("acks = %+v / %+v, want the same seq 1 and alice's pts 1 twice", ack1, ack2)
	}

	var env proto.Envelope
	select {
	case m := <-sub.Channel():
		must(t, json.Unmarshal([]byte(m.Payload), &env))
	case <-time.After(3 * time.Second):
		t.Fatal("no DELIVER envelope published to cs-9")
	}
	if len(env.Targets) != 1 || env.Targets[0].User != "bob" || env.Msg.ServerID != 1 ||
		env.Targets[0].Pts != 1 || env.Targets[0].PtsCount != 1 || env.Kind != proto.UpdateMessage {
		t.Fatalf("envelope = %+v, want one target bob at pts 1, seq 1, kind message", env)
	}
	// The retry re-runs fan-out on purpose (review finding #5): if the first fan-out died after
	// COMMIT, the retry is the only thing that repairs bob's inbox pointer. It must carry the
	// SAME message, so clients drop it as a duplicate by seq.
	select {
	case m := <-sub.Channel():
		var again proto.Envelope
		must(t, json.Unmarshal([]byte(m.Payload), &again))
		if again.Msg.ServerMsgID != env.Msg.ServerMsgID || again.Msg.ServerID != 1 {
			t.Fatalf("re-fanout carried a different message: %+v", again.Msg)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("retried send did not re-run fan-out")
	}

	if _, h := e.history(t, "bob", 1); len(h.Messages) != 1 || h.Messages[0].Body != "ok tối gặp" {
		t.Fatalf("history = %+v", h)
	}
	// The sender's own message is read (her cursor moves to it); bob has not read it.
	if got := e.readCursor(t, "bob", 1); got != 0 {
		t.Fatalf("bob's read cursor = %d, want 0 (1 unread)", got)
	}
	if got := e.readCursor(t, "alice", 1); got != 1 {
		t.Fatalf("alice's read cursor = %d, want 1 (own message, 0 unread)", got)
	}
}

// TestForwardToOwner: core-1 owns every partition. A SEND that lands on core-2 must be
// forwarded to core-1, so seq is still assigned by the single owner.
func TestForwardToOwner(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	_, leases1 := e.startCore(t, "core-1")
	srv2, leases2 := e.startCore(t, "core-2")
	leases1.Tick(ctx)
	leases2.Tick(ctx)

	var ack proto.AckMsg
	if code := post(t, srv2.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "f-1", Body: "hi"}, &ack); code != http.StatusOK {
		t.Fatalf("status = %d", code)
	}
	if ack.ServerID != 1 {
		t.Fatalf("ack = %+v", ack)
	}
	if _, owns := leases2.Epoch(conversation.PartitionOf(1)); owns {
		t.Fatal("core-2 should not own the partition")
	}
}

// TestFencedPartitionHeals (review finding #3): Redis lost its epoch counter (flush, failover)
// while Postgres remembers epoch 100. The first send is fenced and answered "retry"; the
// Router must move the Redis counter past 100 so the very next send succeeds, instead of the
// partition staying fenced forever.
func TestFencedPartitionHeals(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, `UPDATE partition_epoch SET epoch = 100`); err != nil {
		t.Fatal(err)
	}

	m := proto.SendMsg{ConvID: 1, ClientMsgID: "h-1", Body: "hi"}
	if code := post(t, srv.URL, "/send", "alice", "phone", m, nil); code != http.StatusServiceUnavailable {
		t.Fatalf("first send status = %d, want 503 (fenced)", code)
	}
	var ack proto.AckMsg
	if code := post(t, srv.URL, "/send", "alice", "phone", m, &ack); code != http.StatusOK || ack.ServerID != 1 {
		t.Fatalf("retry status = %d ack = %+v, want 200 seq 1", code, ack)
	}
}

// TestReadIsClamped (review finding #8): READ up_to_seq=1e18 would pin unread at 0 forever,
// because the cursor only moves forward. The Router clamps it to the conversation's last seq.
func TestReadIsClamped(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "r-1", Body: "hi"}, nil)
	post(t, srv.URL, "/read", "bob", "pc", proto.ReadMsg{ConvID: 1, UpToSeq: 1e18}, nil)
	if got := e.readCursor(t, "bob", 1); got != 1 {
		t.Fatalf("bob's read cursor = %d, want clamped to 1", got)
	}
}

// must fails the test on a non-nil error.
func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// TestSweeperDeliversWhenFastPathDies (Review Focus #5): the core ACKs and then "crashes"
// before fan-out (SkipFanout). Nothing reaches bob's CS... until the sweeper finds the
// outbox row and fans it out. No client retry, no SYNC needed.
func TestSweeperDeliversWhenFastPathDies(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _, rt := e.startCoreWith(t, "core-1", true)
	must(t, e.reg.Register(ctx, "bob", "pc", "cs-9"))
	sub := e.rdb.Subscribe(ctx, presence.DeliveryChannel(e.rdb.Options().DB, "cs-9"))
	defer sub.Close()
	sub.Receive(ctx)

	var ack proto.AckMsg
	if code := post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "lost", Body: "hi"}, &ack); code != http.StatusOK {
		t.Fatalf("send status = %d", code)
	}
	select {
	case m := <-sub.Channel():
		t.Fatalf("fast path should be skipped, got %s", m.Payload)
	case <-time.After(200 * time.Millisecond):
	}

	sw := corewire.NewSweeper(e.st, rt.Fanout(), 0)
	n, err := sw.SweepOnce(ctx)
	if err != nil || n != 1 {
		t.Fatalf("SweepOnce = %d, %v; want 1", n, err)
	}
	select {
	case m := <-sub.Channel():
		var env proto.Envelope
		must(t, json.Unmarshal([]byte(m.Payload), &env))
		if env.Msg.ServerID != ack.ServerID {
			t.Fatalf("swept envelope = %+v", env)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("sweeper did not deliver")
	}
}

// TestDuplicateSendStillStartsFanout: a retried SEND (same client_msg_id) is a duplicate at the
// store, but direct mode must still start fan-out for it. If the first attempt committed and the
// core died before fan-out, this retry is what bumps the receivers' inbox pointers.
func TestDuplicateSendStillStartsFanout(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	must(t, e.reg.Register(ctx, "bob", "pc", "cs-9"))
	sub := e.rdb.Subscribe(ctx, presence.DeliveryChannel(e.rdb.Options().DB, "cs-9"))
	defer sub.Close()
	sub.Receive(ctx)

	in := proto.SendMsg{ConvID: 1, ClientMsgID: "dup-1", Body: "hi"}
	delivered := func(label string, seq int64) {
		t.Helper()
		select {
		case m := <-sub.Channel():
			var env proto.Envelope
			must(t, json.Unmarshal([]byte(m.Payload), &env))
			if env.Msg.ServerID != seq {
				t.Fatalf("%s delivered seq %d, want %d", label, env.Msg.ServerID, seq)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("no delivery after the %s SEND", label)
		}
	}
	var first, second proto.AckMsg
	if code := post(t, srv.URL, "/send", "alice", "phone", in, &first); code != http.StatusOK {
		t.Fatalf("first send status = %d", code)
	}
	delivered("first", first.ServerID)
	if code := post(t, srv.URL, "/send", "alice", "phone", in, &second); code != http.StatusOK {
		t.Fatalf("duplicate send status = %d", code)
	}
	if second.ServerMsgID != first.ServerMsgID || second.ServerID != first.ServerID {
		t.Fatalf("duplicate ack %+v differs from first %+v", second, first)
	}
	delivered("duplicate", second.ServerID)
}

// TestOutOfOrderIs409: the Router maps OutOfOrderError to 409 with the expected dev_seq, which
// the CS forwards to the client so it can go back or renumber.
func TestOutOfOrderIs409(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	body, _ := json.Marshal(proto.SendMsg{ConvID: 1, ClientMsgID: "o-2", Body: "hi", DevSeq: 2})
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/send", bytes.NewReader(body))
	req.Header.Set(httpchat.HeaderUser, "alice")
	req.Header.Set(httpchat.HeaderDevice, "phone")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var e2 proto.ErrorMsg
	json.NewDecoder(resp.Body).Decode(&e2)
	if resp.StatusCode != http.StatusConflict || e2.Code != proto.CodeOutOfOrder || e2.Expect != 1 || e2.Ref != "o-2" {
		t.Fatalf("status %d body %+v, want 409 out_of_order expect 1", resp.StatusCode, e2)
	}
}

// TestListenerRecoversFast (ZL-M2b): same crash as TestSweeperDeliversWhenFastPathDies, but no
// manual SweepOnce and no 1s poll: the commit notification alone gets bob his message within
// about Grace.
func TestListenerRecoversFast(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	e := newEnv(t)
	srv, _, rt := e.startCoreWith(t, "core-1", true)
	must(t, e.reg.Register(ctx, "bob", "pc", "cs-9"))
	sub := e.rdb.Subscribe(ctx, presence.DeliveryChannel(e.rdb.Options().DB, "cs-9"))
	defer sub.Close()
	sub.Receive(ctx)

	sw := corewire.NewSweeper(e.st, rt.Fanout(), appdelivery.StaleAfter)
	sw.Grace = 200 * time.Millisecond
	ready := make(chan struct{})
	go corewire.ListenOutbox(ctx, e.st, sw, func() { close(ready) })
	<-ready

	start := time.Now()
	post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "fast", Body: "hi"}, nil)
	select {
	case <-sub.Channel():
		if d := time.Since(start); d > 1500*time.Millisecond {
			t.Fatalf("recovered in %s, want well under the 2s poll", d)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("listener did not trigger a sweep")
	}
}
