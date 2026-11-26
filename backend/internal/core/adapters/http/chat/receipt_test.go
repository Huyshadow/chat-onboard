package chat_test

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/huydang/backend/internal/contract/presence"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"net/http"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/cmd/chat/corewire"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
)

// subscribe listens on a CS node's channel and waits until the subscription is live.
func subscribe(t *testing.T, e *env, node string) *redis.PubSub {
	t.Helper()
	sub := e.rdb.Subscribe(context.Background(), presence.DeliveryChannel(e.rdb.Options().DB, node))
	t.Cleanup(func() { sub.Close() })
	if _, err := sub.Receive(context.Background()); err != nil {
		t.Fatal(err)
	}
	return sub
}

// nextReceipt returns the next RECEIPT envelope on sub, skipping message envelopes, or nil if
// none arrives within wait.
func nextReceipt(t *testing.T, sub *redis.PubSub, wait time.Duration) *proto.ReceiptMsg {
	t.Helper()
	deadline := time.After(wait)
	for {
		select {
		case m := <-sub.Channel():
			var env proto.Envelope
			must(t, json.Unmarshal([]byte(m.Payload), &env))
			if env.Receipt != nil {
				return env.Receipt
			}
		case <-deadline:
			return nil
		}
	}
}

// TestReceiptGoesOnlyToSenders (decision 16, Review Focus #5): in group conv 2 only alice has
// sent. carol reading tells alice and not bob; bob's DELIVERED tells alice; alice reading her
// own message tells nobody, not even herself. The SYNC snapshot lists the others' cursors.
func TestReceiptGoesOnlyToSenders(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	must(t, e.reg.Register(ctx, "alice", "pc", "cs-a"))
	must(t, e.reg.Register(ctx, "bob", "pc", "cs-b"))
	toAlice, toBob := subscribe(t, e, "cs-a"), subscribe(t, e, "cs-b")
	post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 2, ClientMsgID: "a-1", Body: "hi all"}, nil)

	if code := post(t, srv.URL, "/read", "carol", "pc", proto.ReadMsg{ConvID: 2, UpToSeq: 1}, nil); code != http.StatusNoContent {
		t.Fatalf("read status %d", code)
	}
	if rc := nextReceipt(t, toAlice, 3*time.Second); rc == nil || *rc != (proto.ReceiptMsg{ConvID: 2, User: "carol", DeliveredSeq: 1, ReadSeq: 1}) {
		t.Fatalf("alice got %+v, want carol delivered 1 read 1", rc)
	}
	if rc := nextReceipt(t, toBob, 300*time.Millisecond); rc != nil {
		t.Fatalf("bob got %+v: he sent nothing, he must not be told", rc)
	}

	post(t, srv.URL, "/delivered", "bob", "pc", proto.DeliveredMsg{ConvID: 2, UpToSeq: 1}, nil)
	if rc := nextReceipt(t, toAlice, 3*time.Second); rc == nil || *rc != (proto.ReceiptMsg{ConvID: 2, User: "bob", DeliveredSeq: 1}) {
		t.Fatalf("alice got %+v, want bob delivered 1 read 0", rc)
	}

	post(t, srv.URL, "/read", "alice", "pc", proto.ReadMsg{ConvID: 2, UpToSeq: 1}, nil)
	if rc := nextReceipt(t, toAlice, 300*time.Millisecond); rc != nil {
		t.Fatalf("alice was sent her own receipt: %+v", rc)
	}

	var page proto.SyncResultMsg
	post(t, srv.URL, "/sync", "alice", "pc", proto.SyncMsg{ConvID: 2}, &page)
	want := []proto.ReceiptMsg{{ConvID: 2, User: "bob", DeliveredSeq: 1}, {ConvID: 2, User: "carol", DeliveredSeq: 1, ReadSeq: 1}}
	if len(page.Receipts) != 2 || page.Receipts[0] != want[0] || page.Receipts[1] != want[1] {
		t.Fatalf("snapshot = %+v, want %+v (alice's own cursor left out)", page.Receipts, want)
	}
}

// TestReceiptCursorClamped (Review Focus #4): a bogus DELIVERED 1e18 would mark every future
// message "delivered" forever. It is clamped to the last real seq, like READ.
func TestReceiptCursorClamped(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "a-1", Body: "hi"}, nil)
	post(t, srv.URL, "/delivered", "bob", "pc", proto.DeliveredMsg{ConvID: 1, UpToSeq: 1e18}, nil)
	var page proto.SyncResultMsg
	post(t, srv.URL, "/sync", "alice", "phone", proto.SyncMsg{ConvID: 1}, &page)
	if len(page.Receipts) != 1 || page.Receipts[0].DeliveredSeq != 1 {
		t.Fatalf("snapshot = %+v, want bob delivered clamped to 1", page.Receipts)
	}
}

// TestSnapshotOnFinalPageOnly (decision 19): a full page means "ask again", so it carries no
// snapshot; the page that catches the client up does.
func TestSnapshotOnFinalPageOnly(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	for i := int64(1); i <= proto.SyncPageSize; i++ {
		if _, _, err := postgres.NewMessages(e.st).Append(ctx, chat.NewMessage{ConvID: 1, ServerID: i, Epoch: 1, Partition: conversation.PartitionOf(1),
			SenderUser: "alice", SenderDevice: "phone", ClientMsgID: fmt.Sprint("p-", i), Body: "x"}); err != nil {
			t.Fatal(err)
		}
	}
	post(t, srv.URL, "/delivered", "bob", "pc", proto.DeliveredMsg{ConvID: 1, UpToSeq: proto.SyncPageSize}, nil)
	var full, last proto.SyncResultMsg
	post(t, srv.URL, "/sync", "alice", "phone", proto.SyncMsg{ConvID: 1}, &full)
	post(t, srv.URL, "/sync", "alice", "phone", proto.SyncMsg{ConvID: 1, FromSeq: proto.SyncPageSize}, &last)
	if len(full.Messages) != proto.SyncPageSize || full.Receipts != nil {
		t.Fatalf("full page: %d msgs, receipts %+v, want 200 and none", len(full.Messages), full.Receipts)
	}
	if len(last.Receipts) != 1 {
		t.Fatalf("final page receipts = %+v, want bob's", last.Receipts)
	}
}

// TestReceiptSendersLoadedOncePerRange (found by `chat sim`, 1000 users): every DELIVERED and
// READ asked Postgres "who sent the messages in (lo, hi]?". In a 200-member group the ~320
// receipts one message brings back all ask about the same range, and each held a pool connection:
// 83,000 receipts were shed in one run and "seen" p99 was 3.1s. The answer for a committed range
// never changes (a recall keeps the sender), so it is loaded once and shared.
func TestReceiptSendersLoadedOncePerRange(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	must(t, e.reg.Register(ctx, "alice", "pc", "cs-a"))
	toAlice := subscribe(t, e, "cs-a")
	post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 2, ClientMsgID: "once-1", Body: "hi all"}, nil)
	before := metrics.ReceiptSenderLoads.Value()
	for _, reader := range []string{"bob", "carol"} {
		for _, dev := range []string{"pc", "phone", "tablet", "watch", "web"} {
			post(t, srv.URL, "/delivered", reader, dev, proto.DeliveredMsg{ConvID: 2, UpToSeq: 1}, nil)
		}
	}
	got := 0
	for nextReceipt(t, toAlice, 2*time.Second) != nil {
		got++
		if got == 2 {
			break
		}
	}
	if got != 2 {
		t.Fatalf("alice got %d receipts, want one per reader (bob, carol)", got)
	}
	if loads := metrics.ReceiptSenderLoads.Value() - before; loads != 1 {
		t.Fatalf("%d sender lookups for one range, want 1", loads)
	}
}

// resetBobCursors puts bob's stored cursors in conv 1 back to 0 now and when the test ends.
// conv_members is not truncated between tests, so a cursor flushed here would otherwise be
// there for the next test (or the next -count run) to find.
func resetBobCursors(t *testing.T, e *env) {
	t.Helper()
	conn, err := pgx.Connect(context.Background(), testenv.URL(t))
	must(t, err)
	t.Cleanup(func() { conn.Close(context.Background()) })
	reset := func() {
		if _, err := conn.Exec(context.Background(),
			`UPDATE conv_members SET delivered_seq = 0, read_seq = 0 WHERE conv_id = 1 AND user_id = 'bob'`); err != nil {
			t.Errorf("reset bob's cursors: %v", err)
		}
	}
	reset()
	t.Cleanup(reset)
}

// TestSyncReceiptsFallBackToPostgres (ZL-M9 RC-15): Redis holds the receipt cursors, and Redis can
// be flushed or replaced. A READ is flushed to Postgres, Redis loses everything, and the SYNC
// snapshot still lists the cursor, read from conv_members.
func TestSyncReceiptsFallBackToPostgres(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	resetBobCursors(t, e)
	flusher := appchat.NewCursorFlusher(e.st, time.Hour) // only the explicit Flush below writes
	srv, _, _ := e.startCoreConf(t, "core-1", func(c *corewire.Config) { c.Cursors = flusher })
	post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "fb-1", Body: "hi"}, nil)
	if code := post(t, srv.URL, "/read", "bob", "pc", proto.ReadMsg{ConvID: 1, UpToSeq: 1}, nil); code != http.StatusNoContent {
		t.Fatalf("read status %d", code)
	}
	must(t, flusher.Flush(ctx))
	must(t, e.rdb.FlushDB(ctx).Err())

	var page proto.SyncResultMsg
	post(t, srv.URL, "/sync", "alice", "phone", proto.SyncMsg{ConvID: 1}, &page)
	want := proto.ReceiptMsg{ConvID: 1, User: "bob", DeliveredSeq: 1, ReadSeq: 1}
	if len(page.Receipts) != 1 || page.Receipts[0] != want {
		t.Fatalf("snapshot after FLUSHDB = %+v, want [%+v] from Postgres", page.Receipts, want)
	}
}
