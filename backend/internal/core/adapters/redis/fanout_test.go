package redis_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"sort"
	"sync/atomic"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/presence"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	redisadapter "github.com/huydang/backend/internal/core/adapters/redis"
	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
)

// counter is a go-redis hook that counts round trips: single commands and pipelines.
type counter struct{ singles, pipelines atomic.Int64 }

// DialHook passes dials through.
func (c *counter) DialHook(next redis.DialHook) redis.DialHook { return next }

// ProcessHook counts one round trip per single command.
func (c *counter) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		c.singles.Add(1)
		return next(ctx, cmd)
	}
}

// ProcessPipelineHook counts one round trip per pipeline, however many commands it carries.
func (c *counter) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return func(ctx context.Context, cmds []redis.Cmder) error {
		c.pipelines.Add(1)
		return next(ctx, cmds)
	}
}

// fixture is a Fanout on the test databases.
type fixture struct {
	fan *appdelivery.Fanout
	st  *postgres.Pool
	rdb *redis.Client
	reg *csredis.Presence
	ib  *redisadapter.Inbox
	pg  *pgx.Conn
}

// newFanout composes the delivery use case over the Redis adapters on rdb, with members from st.
func newFanout(st *postgres.Pool, rdb *redis.Client) *appdelivery.Fanout {
	return appdelivery.NewFanout(st, redisadapter.NewRecipients(rdb), redisadapter.NewPublisher(rdb))
}

// newFixture resets the databases and wires a Fanout.
func newFixture(t *testing.T) *fixture {
	t.Helper()
	ctx := context.Background()
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	pg, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pg.Close(context.Background()) })
	rdb := testenv.Redis(t)
	reg, ib := csredis.NewPresence(rdb), redisadapter.NewInbox(rdb)
	return &fixture{fan: newFanout(st, rdb), st: st, rdb: rdb, reg: reg, ib: ib, pg: pg}
}

// subscribe listens on a CS node's channel and returns its envelopes.
func (f *fixture) subscribe(t *testing.T, node string) <-chan *redis.Message {
	t.Helper()
	sub := f.rdb.Subscribe(context.Background(), presence.DeliveryChannel(f.rdb.Options().DB, node))
	if _, err := sub.Receive(context.Background()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { sub.Close() })
	return sub.Channel()
}

// ptsOf gives each user a pts in the message's log, as Append does for every member it wrote to
// (fan-out pushes a message only at a user's pts, spec §6.1).
func ptsOf(users ...string) map[string]chat.UserPts {
	out := map[string]chat.UserPts{}
	for i, u := range users {
		out[u] = chat.UserPts{Pts: int64(10 + i), PtsCount: 1}
	}
	return out
}

// next waits for one envelope.
func next(t *testing.T, ch <-chan *redis.Message) proto.Envelope {
	t.Helper()
	select {
	case m := <-ch:
		var env proto.Envelope
		json.Unmarshal([]byte(m.Payload), &env)
		return env
	case <-time.After(3 * time.Second):
		t.Fatal("no envelope")
		return proto.Envelope{}
	}
}

// TestDeliverRoundTrips (ZL-M6 WP4, audit P1): fan-out to a big conversation used to make
// sequential Redis round trips per member. It must be at most two pipelines, whatever the size.
// Since v1 the largest group is the 50-member cap (spec §8.13), so that is the size tested. v1/1
// review M3: the per-member inbox writes (inbox:{user} ZADD, inbox_last:{user}) are gone: nothing
// reads them since /inbox was removed (the client's list and unread come from getDifference).
func TestDeliverRoundTrips(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	if _, err := f.pg.Exec(ctx, `INSERT INTO conv_members SELECT 77, 'u' || g FROM generate_series(1, 50) g ON CONFLICT DO NOTHING`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.pg.Exec(context.Background(), `DELETE FROM conv_members WHERE conv_id = 77`) })
	for _, u := range []string{"u1", "u25", "u50"} {
		if err := f.reg.Register(ctx, u, "pc", "cs-a"); err != nil {
			t.Fatal(err)
		}
	}
	ch := f.subscribe(t, "cs-a")
	var c counter
	f.rdb.AddHook(&c)
	members := make([]string, 50)
	for i := range members {
		members[i] = fmt.Sprintf("u%d", i+1)
	}
	if err := f.fan.Deliver(ctx, chat.Message{ConvID: 77, ServerID: 5, Sender: "u1", SenderDevice: "phone", TS: 1000, Pts: ptsOf(members...)}); err != nil {
		t.Fatal(err)
	}
	if c.pipelines.Load() > 2 || c.singles.Load() != 0 {
		t.Fatalf("%d pipelines and %d single commands, want at most 2 and 0", c.pipelines.Load(), c.singles.Load())
	}
	if env := next(t, ch); len(env.Targets) != 3 {
		t.Fatalf("envelope targets %+v, want u1, u25 and u50", env.Targets)
	}
	for _, key := range []string{"inbox:{u37}", "inbox_last:{u37}", "inbox:{u1}", "inbox_last:{u1}"} {
		if n, err := f.rdb.Exists(ctx, key).Result(); err != nil || n != 0 {
			t.Fatalf("%s exists = %d (%v), want no inbox key written", key, n, err)
		}
	}
}

// TestDeliverTargets (ZL-M6 WP4): the rules the pipelining must not change. The sending device
// gets nothing (it has its ACK), the sender's OTHER device does (multi-device), envelopes are
// grouped per CS node, and the sender's read cursor moves to the new seq.
func TestDeliverTargets(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	for _, r := range [][3]string{{"alice", "phone", "cs-1"}, {"alice", "laptop", "cs-2"}, {"bob", "pc", "cs-1"}} {
		if err := f.reg.Register(ctx, r[0], r[1], r[2]); err != nil {
			t.Fatal(err)
		}
	}
	ch1, ch2 := f.subscribe(t, "cs-1"), f.subscribe(t, "cs-2")
	if err := f.fan.Deliver(ctx, chat.Message{ConvID: 2, ServerID: 9, Sender: "alice", SenderDevice: "phone", TS: 1,
		Pts: ptsOf("alice", "bob", "carol")}); err != nil {
		t.Fatal(err)
	}
	names := func(env proto.Envelope) string {
		var out []string
		for _, tg := range env.Targets {
			out = append(out, tg.User+"/"+tg.Device)
		}
		sort.Strings(out)
		return fmt.Sprint(out)
	}
	e1 := next(t, ch1)
	if got := names(e1); got != "[bob/pc]" {
		t.Fatalf("cs-1 targets %s, want [bob/pc] (never the sending device)", got)
	}
	if e1.Targets[0].Pts != 11 || e1.Targets[0].PtsCount != 1 || e1.Kind != proto.UpdateMessage {
		t.Fatalf("bob's target %+v kind %q, want bob's own pts 11 and kind message", e1.Targets[0], e1.Kind)
	}
	if got := names(next(t, ch2)); got != "[alice/laptop]" {
		t.Fatalf("cs-2 targets %s, want [alice/laptop]", got)
	}
	if got, err := f.rdb.Get(ctx, "read:{alice}:2").Int64(); err != nil || got != 9 {
		t.Fatalf("alice's read cursor in conv 2 = %d (%v), want #9", got, err)
	}
}

// TestDeliverReportsRedisDown (ZL-M6 WP4): with Redis unreachable Deliver must return an error,
// never nil, or the caller would delete the outbox row of a message nobody received.
func TestDeliverReportsRedisDown(t *testing.T) {
	f := newFixture(t)
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
	dead := redis.NewClient(&redis.Options{Addr: addr, MaxRetries: -1})
	defer dead.Close()
	fan := newFanout(f.st, dead)
	if err := fan.Deliver(context.Background(), chat.Message{ConvID: 1, ServerID: 1, Sender: "alice", SenderDevice: "phone"}); err == nil {
		t.Fatal("Deliver with Redis down returned nil")
	}
}

// TestDeliverReceiptReachesEveryDevice pins the receipt path: every device of every listed user
// gets the receipt on its CS node's channel (including the reader's own other device), nothing
// lands in the inbox, and a down Redis is an error rather than a silently lost receipt.
func TestDeliverReceiptReachesEveryDevice(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	for _, r := range [][3]string{{"alice", "phone", "cs-1"}, {"alice", "laptop", "cs-2"}, {"bob", "pc", "cs-1"}} {
		if err := f.reg.Register(ctx, r[0], r[1], r[2]); err != nil {
			t.Fatal(err)
		}
	}
	ch1, ch2 := f.subscribe(t, "cs-1"), f.subscribe(t, "cs-2")
	wire := proto.ReceiptMsg{ConvID: 2, User: "bob", DeliveredSeq: 4, ReadSeq: 3}
	rc := chat.ReceiptState{ConvID: 2, User: "bob", DeliveredSeq: 4, ReadSeq: 3}
	if err := f.fan.DeliverReceipt(ctx, rc, []string{"alice", "bob"}); err != nil {
		t.Fatal(err)
	}
	e1, e2 := next(t, ch1), next(t, ch2)
	if e1.Receipt == nil || *e1.Receipt != wire || e1.Msg.ServerID != 0 || len(e1.Targets) != 2 {
		t.Fatalf("cs-1 envelope %+v, want the receipt for alice/phone and bob/pc", e1)
	}
	if e2.Receipt == nil || *e2.Receipt != wire || len(e2.Targets) != 1 || e2.Targets[0].Device != "laptop" {
		t.Fatalf("cs-2 envelope %+v, want the receipt for alice/laptop", e2)
	}
	for _, pattern := range []string{"inbox*{alice}*", "read:{alice}:*"} {
		if keys, err := f.rdb.Keys(ctx, pattern).Result(); err != nil || len(keys) != 0 {
			t.Fatalf("a receipt wrote alice's inbox or read cursor: %v (%v)", keys, err)
		}
	}

	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
	dead := redis.NewClient(&redis.Options{Addr: addr, MaxRetries: -1})
	defer dead.Close()
	if err := newFanout(f.st, dead).DeliverReceipt(ctx, rc, []string{"alice"}); err == nil {
		t.Fatal("DeliverReceipt with Redis down returned nil")
	}
}

// legacyDeliverPipelines is how many Redis round trips the legacy internal/fanout made to deliver
// one message to a 3-member conversation at R4's commit (80bbdc1): one pipeline for the inbox
// bumps, the sender's cursor and the session lookups, a second for the PUBLISHes, and no single
// commands. The port split of R5 must not add one.
const legacyDeliverPipelines = 2

// TestFanoutRoundTrips (R5): delivering to a 3-member conversation costs exactly the round trips
// the legacy fan-out did, however the ports divide the work between them.
func TestFanoutRoundTrips(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	// conv 2 is alice, bob and carol in the test seed (see TestRangeAndMembers).
	for _, r := range [][3]string{{"alice", "phone", "cs-1"}, {"bob", "pc", "cs-1"}, {"carol", "pc", "cs-2"}} {
		if err := f.reg.Register(ctx, r[0], r[1], r[2]); err != nil {
			t.Fatal(err)
		}
	}
	ch1, ch2 := f.subscribe(t, "cs-1"), f.subscribe(t, "cs-2")
	var c counter
	f.rdb.AddHook(&c)
	if err := f.fan.Deliver(ctx, chat.Message{ConvID: 2, ServerID: 1, Sender: "alice", SenderDevice: "phone", TS: 1,
		Pts: ptsOf("alice", "bob", "carol")}); err != nil {
		t.Fatal(err)
	}
	if got := c.pipelines.Load(); got != legacyDeliverPipelines || c.singles.Load() != 0 {
		t.Fatalf("%d pipelines and %d single commands, want exactly %d and 0", got, c.singles.Load(), legacyDeliverPipelines)
	}
	next(t, ch1)
	next(t, ch2)
}
