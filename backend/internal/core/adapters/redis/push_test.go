package redis_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/presence"
	"github.com/huydang/backend/internal/contract/proto"
	redisadapter "github.com/huydang/backend/internal/core/adapters/redis"
	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/queue"
	"github.com/huydang/backend/internal/testenv"
	goredis "github.com/redis/go-redis/v9"
)

// online registers device on node the way the CS does (presence hash device → node).
func online(t *testing.T, rdb *goredis.Client, user, device, node string) {
	t.Helper()
	if err := rdb.HSet(context.Background(), presence.SessionsKey(user), device, node).Err(); err != nil {
		t.Fatal(err)
	}
}

func listen(t *testing.T, rdb *goredis.Client, node string) <-chan *goredis.Message {
	t.Helper()
	sub := rdb.Subscribe(context.Background(), presence.DeliveryChannel(rdb.Options().DB, node))
	if _, err := sub.Receive(context.Background()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { sub.Close() })
	return sub.Channel()
}

func envelope(t *testing.T, ch <-chan *goredis.Message) proto.Envelope {
	t.Helper()
	select {
	case m := <-ch:
		var env proto.Envelope
		if err := json.Unmarshal([]byte(m.Payload), &env); err != nil {
			t.Fatal(err)
		}
		return env
	case <-time.After(3 * time.Second):
		t.Fatal("no envelope")
	}
	return proto.Envelope{}
}

// TestPushEnvelopeCarriesEachDevicesEntries: one envelope per CS node, each device with its own
// action_ids and the message, client_msg_id included.
func TestPushEnvelopeCarriesEachDevicesEntries(t *testing.T) {
	rdb := testenv.Redis(t)
	online(t, rdb, "bob", "pc", "cs-a")
	online(t, rdb, "bob", "phone", "cs-a")
	ch := listen(t, rdb, "cs-a")
	pub := redisadapter.NewPublisher(rdb)
	m := chat.Message{ConvID: 1, ServerID: 900, ClientMsgID: "c-9", Sender: "alice", Body: "hi"}
	err := pub.PublishPush(context.Background(), map[string][]appdelivery.DevicePush{"cs-a": {
		{Target: appdelivery.Target{User: "bob", Device: "pc"}, Entries: []queue.Entry{{ActionID: 3, Kind: queue.KindMsg, ConvID: 1, ServerID: 900, Msg: &m}}},
		{Target: appdelivery.Target{User: "bob", Device: "phone"}, Entries: []queue.Entry{{ActionID: 8, Kind: queue.KindMsg, ConvID: 1, ServerID: 900, Msg: &m}}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	env := envelope(t, ch)
	if len(env.Pushes) != 2 || env.Pushes[0].Device != "pc" || env.Pushes[0].Entries[0].ActionID != 3 ||
		env.Pushes[1].Entries[0].ActionID != 8 || env.Pushes[0].Entries[0].Msg.ClientMsgID != "c-9" {
		t.Fatalf("envelope = %+v", env)
	}
}

// TestSyncNeededEnvelope: SYNC_NEEDED names the devices, nothing else.
func TestSyncNeededEnvelope(t *testing.T) {
	rdb := testenv.Redis(t)
	ch := listen(t, rdb, "cs-b")
	err := redisadapter.NewPublisher(rdb).PublishSyncNeeded(context.Background(),
		map[string][]appdelivery.Target{"cs-b": {{User: "bob", Device: "pc"}}})
	if err != nil {
		t.Fatal(err)
	}
	env := envelope(t, ch)
	if len(env.SyncNeeded) != 1 || env.SyncNeeded[0].Device != "pc" || len(env.Pushes) != 0 {
		t.Fatalf("envelope = %+v", env)
	}
}

// TestHeadsOnlyGoUp: two cores may publish a device's head out of order; the stored head is the
// highest, which the CS reads for PONG.
func TestHeadsOnlyGoUp(t *testing.T) {
	rdb := testenv.Redis(t)
	h := redisadapter.NewHeads(rdb)
	ctx := context.Background()
	bob := queue.Device{User: "bob", Device: "pc"}
	for _, n := range []int64{5, 3} {
		if err := h.SetHeads(ctx, map[queue.Device]int64{bob: n}); err != nil {
			t.Fatal(err)
		}
	}
	if got, err := h.Head(ctx, bob); err != nil || got != 5 {
		t.Fatalf("head = %d, %v; want 5", got, err)
	}
	if got, err := h.Head(ctx, queue.Device{User: "nobody", Device: "x"}); err != nil || got != 0 {
		t.Fatalf("unknown head = %d, %v; want 0", got, err)
	}
}

// TestBumpMovesSidebarAndSendersRead: a message bumps the member's sidebar to its server_id, and
// the sender's read cursor too (you have read your own message).
func TestBumpMovesSidebarAndSendersRead(t *testing.T) {
	rdb := testenv.Redis(t)
	r := redisadapter.NewRecipients(rdb)
	ctx := context.Background()
	m := chat.Message{ConvID: 4, ServerID: 777, Sender: "alice", TS: 1000}
	if err := r.Bump(ctx, []appdelivery.Bump{{User: "bob", Msg: m}, {User: "alice", Msg: m}}); err != nil {
		t.Fatal(err)
	}
	ib := redisadapter.NewInbox(rdb)
	bobs, err := ib.List(ctx, "bob", 10)
	if err != nil || len(bobs) != 1 || bobs[0].LastServerID != 777 || bobs[0].ReadID != 0 {
		t.Fatalf("bob's sidebar = %+v, %v", bobs, err)
	}
	alices, _ := ib.List(ctx, "alice", 10)
	if len(alices) != 1 || alices[0].ReadID != 777 {
		t.Fatalf("alice's sidebar = %+v, want read up to her own message", alices)
	}
}
