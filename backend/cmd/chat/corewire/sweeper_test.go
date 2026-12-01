package corewire_test

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/domain/chat"
	"net"
	"testing"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/presence"
	"github.com/huydang/backend/internal/contract/proto"
	redisadapter "github.com/huydang/backend/internal/core/adapters/redis"
	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
)

// newFanout composes the delivery use case over the Redis adapters on rdb, with members from st.
func newFanout(st *postgres.Pool, rdb *redis.Client) *appdelivery.Fanout {
	return appdelivery.NewFanout(st, redisadapter.NewRecipients(rdb), redisadapter.NewPublisher(rdb))
}

// TestSweeperBacksOffFailingRow (ZL-M6, audit test debt): a row whose fan-out fails (Redis down)
// must stay in the outbox with attempts+1 and a later next_try, and the very next sweep must
// skip it instead of hammering the same failure; once Redis is back, it is delivered and gone.
func TestSweeperBacksOffFailingRow(t *testing.T) {
	ctx := context.Background()
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, _, err := postgres.NewMessages(st).Append(ctx, chat.NewMessage{ConvID: 1, ServerID: 1, Epoch: 1, Partition: conversation.PartitionOf(1),
		SenderUser: "alice", SenderDevice: "phone", ClientMsgID: "r-1", Body: "x"}); err != nil {
		t.Fatal(err)
	}
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
	dead := redis.NewClient(&redis.Options{Addr: addr, MaxRetries: -1})
	defer dead.Close()
	broken := corewire.NewSweeper(st, newFanout(st, dead), 0)
	if n, err := broken.SweepOnce(ctx); err != nil || n != 0 {
		t.Fatalf("sweep with Redis down = %d, %v; want 0 delivered", n, err)
	}
	pg, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer pg.Close(ctx)
	var attempts int
	var later bool
	if err := pg.QueryRow(ctx, `SELECT attempts, next_try > now() FROM outbox WHERE conv_id = 1 AND server_id = 1`).Scan(&attempts, &later); err != nil {
		t.Fatal(err)
	}
	if attempts != 1 || !later {
		t.Fatalf("after a failed sweep: attempts %d, next_try later %v; want 1, true", attempts, later)
	}
	if n, _ := broken.SweepOnce(ctx); n != 0 {
		t.Fatalf("the backed-off row was swept again at once (%d)", n)
	}
	if _, err := pg.Exec(ctx, `UPDATE outbox SET next_try = now()`); err != nil {
		t.Fatal(err)
	}
	rdb := testenv.Redis(t)
	healthy := corewire.NewSweeper(st, newFanout(st, rdb), 0)
	if n, err := healthy.SweepOnce(ctx); err != nil || n != 1 {
		t.Fatalf("sweep with Redis back = %d, %v; want 1", n, err)
	}
}

// relayFixture commits n messages in conv 2 (alice+bob) without fanning them out, the state a
// core leaves behind when it dies between COMMIT and fan-out, and subscribes to bob's CS node.
func relayFixture(t *testing.T, n int, grace time.Duration) (*postgres.Pool, *appdelivery.Sweeper, *pgx.Conn, <-chan *redis.Message) {
	t.Helper()
	return relayFixtureStale(t, n, grace, 0)
}

// relayFixtureStale is relayFixture with the sweeper's poll threshold (staleAfter) set.
func relayFixtureStale(t *testing.T, n int, grace, staleAfter time.Duration) (*postgres.Pool, *appdelivery.Sweeper, *pgx.Conn, <-chan *redis.Message) {
	t.Helper()
	ctx := context.Background()
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	for i := 1; i <= n; i++ {
		if _, _, err := postgres.NewMessages(st).Append(ctx, chat.NewMessage{ConvID: 2, ServerID: int64(i), Epoch: 1, Partition: conversation.PartitionOf(2),
			SenderUser: "alice", SenderDevice: "phone", ClientMsgID: fmt.Sprintf("c-%d", i), Body: "x"}); err != nil {
			t.Fatal(err)
		}
	}
	pg, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pg.Close(context.Background()) })
	rdb := testenv.Redis(t)
	if err := csredis.NewPresence(rdb).Register(ctx, "bob", "pc", "cs-r"); err != nil {
		t.Fatal(err)
	}
	sub := rdb.Subscribe(ctx, presence.DeliveryChannel(rdb.Options().DB, "cs-r"))
	if _, err := sub.Receive(ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { sub.Close() })
	sw := corewire.NewSweeper(st, newFanout(st, rdb), staleAfter)
	sw.Grace = grace
	return st, sw, pg, sub.Channel()
}

func outboxCount(t *testing.T, pg *pgx.Conn) int {
	t.Helper()
	var n int
	if err := pg.QueryRow(context.Background(), `SELECT count(*) FROM outbox`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// TestRunDeliversRowsADeadCoreLeftBehind: the guaranteed path. A committed row nobody fanned
// out must be delivered to the recipient and removed from the outbox by the poll loop alone,
// with no notification involved, and Run must return when its context ends.
func TestRunDeliversRowsADeadCoreLeftBehind(t *testing.T) {
	_, sw, pg, ch := relayFixture(t, 1, time.Hour)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { sw.Run(ctx); close(done) }()
	select {
	case m := <-ch:
		var env proto.Envelope
		if err := json.Unmarshal([]byte(m.Payload), &env); err != nil || env.Msg.ServerID != 1 {
			t.Fatalf("delivered %+v (%v), want seq 1", env, err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run never delivered the orphaned outbox row")
	}
	testenv.Eventually(t, 3*time.Second, "outbox row removed", func() bool { return outboxCount(t, pg) == 0 })
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not stop after its context was cancelled")
	}
}

// TestRunDeliversRowsLeftByAFormerKafkaCore: a row a core running the removed Kafka mode left
// behind (attempts > 0, backoff over) is delivered by the direct sweeper like any other.
func TestRunDeliversRowsLeftByAFormerKafkaCore(t *testing.T) {
	_, sw, pg, ch := relayFixture(t, 1, time.Hour)
	ctx := context.Background()
	if _, err := pg.Exec(ctx, `UPDATE outbox SET attempts = 3, next_try = now() - interval '1 minute'`); err != nil {
		t.Fatal(err)
	}
	if n, err := sw.SweepOnce(ctx); err != nil || n != 1 {
		t.Fatalf("SweepOnce = %d, %v; want 1 delivered", n, err)
	}
	select {
	case m := <-ch:
		var env proto.Envelope
		if err := json.Unmarshal([]byte(m.Payload), &env); err != nil || env.Msg.ServerID != 1 {
			t.Fatalf("delivered %+v (%v), want seq 1", env, err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the leftover row was not delivered")
	}
	if n := outboxCount(t, pg); n != 0 {
		t.Fatalf("outbox rows left = %d, want 0", n)
	}
}

// TestDrainClearsBacklogBeyondOneBatch: after Redis was down for a while the backlog can exceed
// appdelivery.BatchSize; drain must keep going until a short batch, not stop after 100 rows.
func TestDrainClearsBacklogBeyondOneBatch(t *testing.T) {
	_, sw, pg, _ := relayFixture(t, appdelivery.BatchSize+20, time.Hour)
	sw.Drain(context.Background(), 0)
	if n := outboxCount(t, pg); n != 0 {
		t.Fatalf("%d outbox rows left after drain, want 0 (backlog was %d)", n, appdelivery.BatchSize+20)
	}
}

// TestListenWakesSweeperAfterCommit: the fast recovery path. A commit's NOTIFY must wake the
// sweeper, which after Grace delivers the row; a burst of commits is coalesced; onReady fires.
// Ending ctx stops Listen.
func TestListenWakesSweeperAfterCommit(t *testing.T) {
	lst, sw, pg, ch := relayFixture(t, 0, 50*time.Millisecond)
	ctx, cancel := context.WithCancel(context.Background())
	ready := make(chan struct{})
	done := make(chan struct{})
	go func() { corewire.ListenOutbox(ctx, lst, sw, func() { close(ready) }); close(done) }()
	select {
	case <-ready:
	case <-time.After(3 * time.Second):
		t.Fatal("Listen never became ready")
	}
	st, err := postgres.Open(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	for i := 1; i <= 3; i++ {
		if _, _, err := postgres.NewMessages(st).Append(ctx, chat.NewMessage{ConvID: 2, ServerID: int64(i), Epoch: 1, Partition: conversation.PartitionOf(2),
			SenderUser: "alice", SenderDevice: "phone", ClientMsgID: fmt.Sprintf("n-%d", i), Body: "x"}); err != nil {
			t.Fatal(err)
		}
	}
	testenv.Eventually(t, 5*time.Second, "notified sweep delivered all rows", func() bool { return outboxCount(t, pg) == 0 })
	select {
	case <-ch:
	default:
		t.Fatal("rows left the outbox but nothing was published")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Listen did not stop after its context was cancelled")
	}
}

// TestWakeCoalescesAndRespectsCancel: 1,000 notifications must schedule one sweep (pending
// flag), and a sweep scheduled before ctx was cancelled must not run afterwards.
func TestWakeCoalescesAndRespectsCancel(t *testing.T) {
	_, sw, pg, _ := relayFixture(t, 1, 100*time.Millisecond)
	ctx, cancel := context.WithCancel(context.Background())
	sw.Wake(ctx)
	first := sw.Pending()
	sw.Wake(ctx)
	if !first {
		t.Fatal("wake did not mark a sweep as pending")
	}
	cancel()
	time.Sleep(400 * time.Millisecond)
	if sw.Pending() {
		t.Fatal("pending stayed set after the timer fired")
	}
	if n := outboxCount(t, pg); n != 1 {
		t.Fatalf("outbox has %d rows, want 1: a sweep ran after ctx was cancelled", n)
	}
}

// TestPollingRecoversWithoutCommitNotifications pins the direct core's recovery contract:
// dropping a process after COMMIT must not require a per-message NOTIFY to wake another core.
func TestPollingRecoversWithoutCommitNotifications(t *testing.T) {
	lst, sw, pg, ch := relayFixtureStale(t, 0, time.Hour, appdelivery.StaleAfter)
	msgs := postgres.NewMessages(lst)
	msgs.SkipNotify = true
	if _, _, err := msgs.Append(context.Background(), chat.NewMessage{ConvID: 2, ServerID: 1, Epoch: 1, Partition: 2, SenderUser: "alice", SenderDevice: "phone", ClientMsgID: "poll-only", Body: "orphan"}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() { defer close(done); sw.Run(ctx) }()
	defer func() { cancel(); <-done }()
	select {
	case <-ch:
	case <-time.After(1500 * time.Millisecond):
		t.Fatal("poll-only recovery exceeded 1.5 seconds")
	}
	testenv.Eventually(t, time.Second, "orphan removed", func() bool { return outboxCount(t, pg) == 0 })
}

// TestSweeperRedeliversMessageAfterCoreKill (G8, v1/4: the outbox is keyed by server_id, kind,
// rev): a core killed between COMMIT and fan-out leaves the message row; the sweeper delivers it
// once, to every member but the sender, at the pts the commit wrote for that member.
func TestSweeperRedeliversMessageAfterCoreKill(t *testing.T) {
	_, sw, pg, ch := relayFixture(t, 1, 0)
	ctx := context.Background()
	var bobPts int64
	if err := pg.QueryRow(ctx, `SELECT pts FROM user_updates WHERE user_id = 'bob' AND conv_id = 2 AND kind = 'message'`).Scan(&bobPts); err != nil {
		t.Fatal(err)
	}
	if n, err := sw.SweepOnce(ctx); err != nil || n != 1 {
		t.Fatalf("sweep = %d, %v; want 1", n, err)
	}
	select {
	case m := <-ch:
		var env proto.Envelope
		if err := json.Unmarshal([]byte(m.Payload), &env); err != nil {
			t.Fatal(err)
		}
		if env.Msg.ServerID != 1 || env.Kind != proto.UpdateMessage || len(env.Targets) != 1 ||
			env.Targets[0].User != "bob" || env.Targets[0].Pts != bobPts {
			t.Fatalf("envelope = %+v, want message 1 for bob at pts %d", env, bobPts)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the sweeper published nothing for the message row")
	}
	if n, _ := sw.SweepOnce(ctx); n != 0 || outboxCount(t, pg) != 0 {
		t.Fatalf("a delivered row stayed: swept again %d, outbox %d", n, outboxCount(t, pg))
	}
}

// TestSweeperRedeliversReactAfterCoreKill (G8): the same for a react row. A react batch was
// committed with no fast path, so it left one `react` update per member at rev 1 and an outbox row
// keyed by that rev. The sweeper reads each member's pts from user_updates (conv_id, server_id,
// kind, rev), joins the message's full reaction set and the tap, and pushes the update to every
// member device, the tapping member's other devices included.
func TestSweeperRedeliversReactAfterCoreKill(t *testing.T) {
	st, sw, pg, ch := relayFixture(t, 1, 0)
	ctx := context.Background()
	if n, err := sw.SweepOnce(ctx); err != nil || n != 1 {
		t.Fatalf("message sweep = %d, %v", n, err)
	}
	<-ch
	svc := appreaction.NewService(appreaction.Deps{Store: postgres.NewFrames(st)}) // no fast path
	res, err := svc.ApplyBatch(ctx, reaction.Actor{User: "alice", Device: "phone"}, 2, []reaction.Item{
		{ClientReactID: "k-1", ServerID: 1, ReactKey: "like", Op: reaction.OpAdd, Effect: reaction.EffectBig}})
	if err != nil || res[0].Status != reaction.StatusOK {
		t.Fatalf("react batch = %+v, %v", res, err)
	}
	bobPts := res[0].Pts["bob"].Pts
	if n, err := sw.SweepOnce(ctx); err != nil || n != 1 {
		t.Fatalf("react sweep = %d, %v; want 1", n, err)
	}
	select {
	case m := <-ch:
		var env proto.Envelope
		if err := json.Unmarshal([]byte(m.Payload), &env); err != nil {
			t.Fatal(err)
		}
		u := env.Update
		if u == nil || u.Kind != proto.UpdateReact || u.ServerID != 1 || u.ConvID != 2 || env.Msg.ServerID != 0 ||
			len(env.Targets) != 1 || env.Targets[0].User != "bob" || env.Targets[0].Pts != bobPts {
			t.Fatalf("envelope = %+v (update %+v), want the react update for bob at pts %d", env, u, bobPts)
		}
		if u.React == nil || u.React.Rev != 1 || len(u.React.Rows) != 1 || u.React.Rows[0] != (proto.MessageReactMsg{User: "alice", ReactKey: "like", Count: 1}) ||
			u.React.Op == nil || u.React.Op.ClientReactID != "k-1" || u.React.Op.Effect != "big" || u.React.Op.Device != "phone" {
			t.Fatalf("react payload = %+v, want the full set at rev 1 and the tap k-1", u.React)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the sweeper published nothing for the react row")
	}
	if outboxCount(t, pg) != 0 {
		t.Fatal("react row left in the outbox")
	}
	if n, _ := sw.SweepOnce(ctx); n != 0 {
		t.Fatalf("a delivered react row was swept again (%d)", n)
	}
}
