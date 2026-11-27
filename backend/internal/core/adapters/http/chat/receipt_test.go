package chat_test

import (
	"context"
	"encoding/json"
	"github.com/huydang/backend/internal/contract/presence"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/proto"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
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
// own message tells nobody, not even herself. The history snapshot lists the others' cursors.
func TestReceiptGoesOnlyToSenders(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	must(t, e.reg.Register(ctx, "alice", "pc", "cs-a"))
	must(t, e.reg.Register(ctx, "bob", "pc", "cs-b"))
	toAlice, toBob := subscribe(t, e, "cs-a"), subscribe(t, e, "cs-b")
	postSend(t, srv.URL, "alice", "phone", 2, proto.SendItem{ClientMsgID: "a-1", Body: "hi all"}, nil)

	if code := post(t, srv.URL, "/read", "carol", "pc", proto.ReadMsg{ConvID: 2, UpTo: 1}, nil); code != http.StatusOK {
		t.Fatalf("read status %d", code)
	}
	rc := nextReceipt(t, toAlice, 3*time.Second)
	if rc == nil || rc.ReadAt <= 0 || *rc != (proto.ReceiptMsg{ConvID: 2, User: "carol", DeliveredID: 1, ReadID: 1, ReadAt: rc.ReadAt}) {
		t.Fatalf("alice got %+v, want carol delivered 1 read 1 with read_at", rc)
	}
	carolAt := rc.ReadAt
	if rc := nextReceipt(t, toBob, 300*time.Millisecond); rc != nil {
		t.Fatalf("bob got %+v: he sent nothing, he must not be told", rc)
	}

	post(t, srv.URL, "/delivered", "bob", "pc", delivered(2, 1), nil)
	if rc := nextReceipt(t, toAlice, 3*time.Second); rc == nil || *rc != (proto.ReceiptMsg{ConvID: 2, User: "bob", DeliveredID: 1}) {
		t.Fatalf("alice got %+v, want bob delivered 1 read 0", rc)
	}

	post(t, srv.URL, "/read", "alice", "pc", proto.ReadMsg{ConvID: 2, UpTo: 1}, nil)
	if rc := nextReceipt(t, toAlice, 300*time.Millisecond); rc != nil {
		t.Fatalf("alice was sent her own receipt: %+v", rc)
	}

	_, page := e.history(t, "alice", 2)
	want := []proto.ReceiptMsg{{ConvID: 2, User: "bob", DeliveredID: 1}, {ConvID: 2, User: "carol", DeliveredID: 1, ReadID: 1, ReadAt: carolAt}}
	if len(page.Receipts) != 2 || page.Receipts[0] != want[0] || page.Receipts[1] != want[1] {
		t.Fatalf("snapshot = %+v, want %+v (alice's own cursor left out)", page.Receipts, want)
	}
}

// TestReceiptCursorClamped (Review Focus #4): a bogus DELIVERED 1e18 would mark every future
// message "delivered" forever. It is clamped to the last real seq, like READ.
func TestReceiptCursorClamped(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	postSend(t, srv.URL, "alice", "phone", 1, proto.SendItem{ClientMsgID: "a-1", Body: "hi"}, nil)
	post(t, srv.URL, "/delivered", "bob", "pc", delivered(1, 1e18), nil)
	_, page := e.history(t, "alice", 1)
	if len(page.Receipts) != 1 || page.Receipts[0].DeliveredID != 1 {
		t.Fatalf("snapshot = %+v, want bob delivered clamped to 1", page.Receipts)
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
	postSend(t, srv.URL, "alice", "phone", 2, proto.SendItem{ClientMsgID: "once-1", Body: "hi all"}, nil)
	before := metrics.ReceiptSenderLoads.Value()
	for _, reader := range []string{"bob", "carol"} {
		for _, dev := range []string{"pc", "phone", "tablet", "watch", "web"} {
			post(t, srv.URL, "/delivered", reader, dev, delivered(2, 1), nil)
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
func resetBobCursors(t *testing.T, e *env) { resetMember(t, 1, "bob"); resetMember(t, 2, "bob") }

// resetMember zeroes user's receipt cursors and read_at in conv now and when the test ends
// (conv_members is not truncated between tests).
func resetMember(t *testing.T, conv int64, user string) {
	t.Helper()
	conn, err := pgx.Connect(context.Background(), testenv.URL(t))
	must(t, err)
	t.Cleanup(func() { conn.Close(context.Background()) })
	reset := func() {
		if _, err := conn.Exec(context.Background(),
			`UPDATE conv_members SET delivered_id = 0, read_id = 0, read_at = NULL WHERE conv_id = $1 AND user_id = $2`, conv, user); err != nil {
			t.Errorf("reset %s's cursors in %d: %v", user, conv, err)
		}
	}
	reset()
	t.Cleanup(reset)
}

// TestSyncReceiptsFallBackToPostgres (ZL-M9 RC-15): Redis holds the receipt cursors, and Redis can
// be flushed or replaced. A READ is flushed to Postgres, Redis loses everything, and the history
// snapshot still lists the cursor, read from conv_members.
func TestSyncReceiptsFallBackToPostgres(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	resetBobCursors(t, e)
	flusher := appchat.NewCursorFlusher(e.st, time.Hour) // only the explicit Flush below writes
	srv, _, _ := e.startCoreConf(t, "core-1", func(c *corewire.Config) { c.Cursors = flusher })
	postSend(t, srv.URL, "alice", "phone", 1, proto.SendItem{ClientMsgID: "fb-1", Body: "hi"}, nil)
	before := time.Now().UnixMilli()
	if code := post(t, srv.URL, "/read", "bob", "pc", proto.ReadMsg{ConvID: 1, UpTo: 1}, nil); code != http.StatusOK {
		t.Fatalf("read status %d", code)
	}
	must(t, flusher.Flush(ctx))
	must(t, e.rdb.FlushDB(ctx).Err())

	_, page := e.history(t, "alice", 1)
	want := proto.ReceiptMsg{ConvID: 1, User: "bob", DeliveredID: 1, ReadID: 1}
	if len(page.Receipts) == 1 && page.Receipts[0].ReadAt >= before && page.Receipts[0].ReadAt <= time.Now().UnixMilli() {
		want.ReadAt = page.Receipts[0].ReadAt // read_at is the server's time of bob's READ
	}
	if len(page.Receipts) != 1 || page.Receipts[0] != want {
		t.Fatalf("snapshot after FLUSHDB = %+v, want [%+v] from Postgres", page.Receipts, want)
	}
}

// nextUpdate returns the next envelope on sub that carries a non-message update (v1/3: my READ),
// skipping the others, or nil if none arrives within wait.
func nextUpdate(t *testing.T, sub *redis.PubSub, wait time.Duration) *proto.Envelope {
	t.Helper()
	deadline := time.After(wait)
	for {
		select {
		case m := <-sub.Channel():
			var env proto.Envelope
			must(t, json.Unmarshal([]byte(m.Payload), &env))
			if env.Update != nil {
				return &env
			}
		case <-deadline:
			return nil
		}
	}
}

// TestReadAnswersPtsAndPushesMyOtherDevices (v1/3, Review Focus 2): bob reads on his pc → the
// answer is READ_ACK's payload (conv, up_to, pts, pts_count 1), and his phone gets the `read`
// update at that pts; the pc gets no push. A second READ at the same up_to moves nothing: pts 0.
func TestReadAnswersPtsAndPushesMyOtherDevices(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	resetBobCursors(t, e)
	srv, _ := e.startCore(t, "core-1")
	must(t, e.reg.Register(ctx, "bob", "pc", "cs-a"))
	must(t, e.reg.Register(ctx, "bob", "phone", "cs-b"))
	toPC, toPhone := subscribe(t, e, "cs-a"), subscribe(t, e, "cs-b")
	postSend(t, srv.URL, "alice", "phone", 1, proto.SendItem{ClientMsgID: "a-1", Body: "hi"}, nil)

	var ack proto.ReadAckMsg
	if code := post(t, srv.URL, "/read", "bob", "pc", proto.ReadMsg{ConvID: 1, UpTo: 1}, &ack); code != http.StatusOK {
		t.Fatalf("read status %d, want 200 with READ_ACK", code)
	}
	if ack.ConvID != 1 || ack.UpTo != 1 || ack.Pts <= 0 || ack.PtsCount != 1 {
		t.Fatalf("READ_ACK = %+v, want conv 1 up to 1 with a pts", ack)
	}
	env := nextUpdate(t, toPhone, 3*time.Second)
	if env == nil || len(env.Targets) != 1 || env.Targets[0] != (proto.Target{User: "bob", Device: "phone", Pts: ack.Pts, PtsCount: 1}) {
		t.Fatalf("phone envelope = %+v, want bob's phone at pts %d", env, ack.Pts)
	}
	if u := env.Update; u.Kind != proto.UpdateRead || u.ConvID != 1 || u.ServerID != 1 || u.Read == nil || u.Read.UpTo != 1 || u.Read.ReadAt <= 0 {
		t.Fatalf("pushed update = %+v (read %+v), want read up to 1 with read_at", u, u.Read)
	}
	if env := nextUpdate(t, toPC, 300*time.Millisecond); env != nil {
		t.Fatalf("the reading device was pushed its own READ: %+v", env)
	}

	var again proto.ReadAckMsg
	if code := post(t, srv.URL, "/read", "bob", "pc", proto.ReadMsg{ConvID: 1, UpTo: 1}, &again); code != http.StatusOK ||
		again != (proto.ReadAckMsg{ConvID: 1, UpTo: 1}) {
		t.Fatalf("repeat READ = %d %+v, want 200 with pts 0", code, again)
	}
}

// delivered is a DELIVERED frame's payload for the given (conv, up_to) pairs.
func delivered(pairs ...int64) proto.DeliveredMsg {
	var m proto.DeliveredMsg
	for i := 0; i+1 < len(pairs); i += 2 {
		m.Items = append(m.Items, proto.DeliveredItem{ConvID: pairs[i], UpTo: pairs[i+1]})
	}
	return m
}

// TestDeliveredManyChatsOneFrame (v1/3, "DELIVERED for all chats in 1 call"): one DELIVERED with
// items for conv 1 and conv 2 moves bob's delivered_id in both, and alice (who sent in both) gets
// one RECEIPT per chat.
func TestDeliveredManyChatsOneFrame(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	resetBobCursors(t, e)
	srv, _ := e.startCore(t, "core-1")
	must(t, e.reg.Register(ctx, "alice", "pc", "cs-a"))
	toAlice := subscribe(t, e, "cs-a")
	postSend(t, srv.URL, "alice", "phone", 1, proto.SendItem{ClientMsgID: "dm-1", Body: "one"}, nil)
	postSend(t, srv.URL, "alice", "phone", 2, proto.SendItem{ClientMsgID: "dm-2", Body: "two"}, nil)

	if code := post(t, srv.URL, "/delivered", "bob", "pc", delivered(1, 1, 2, 1), nil); code != http.StatusNoContent {
		t.Fatalf("delivered status %d", code)
	}
	got := map[int64]proto.ReceiptMsg{}
	for range 2 {
		rc := nextReceipt(t, toAlice, 3*time.Second)
		if rc == nil {
			t.Fatalf("alice got receipts %+v, want one per chat", got)
		}
		got[rc.ConvID] = *rc
	}
	for _, conv := range []int64{1, 2} {
		if got[conv] != (proto.ReceiptMsg{ConvID: conv, User: "bob", DeliveredID: 1}) {
			t.Fatalf("receipt for conv %d = %+v, want bob delivered 1", conv, got[conv])
		}
	}
}

// TestDeliveredOver50Rejected (Zalo MAX_CHUNK_WS): a DELIVERED with more than 50 chats, or with
// none, is bad_request and moves nothing.
func TestDeliveredOver50Rejected(t *testing.T) {
	e := newEnv(t)
	resetBobCursors(t, e)
	srv, _ := e.startCore(t, "core-1")
	postSend(t, srv.URL, "alice", "phone", 1, proto.SendItem{ClientMsgID: "o50-1", Body: "hi"}, nil)
	var pairs []int64
	for i := range int64(proto.MaxDeliveredItems + 1) {
		pairs = append(pairs, 1+i%2, 1)
	}
	if code := post(t, srv.URL, "/delivered", "bob", "pc", delivered(pairs...), nil); code != http.StatusBadRequest {
		t.Fatalf("51 items: status %d, want 400", code)
	}
	if code := post(t, srv.URL, "/delivered", "bob", "pc", delivered(), nil); code != http.StatusBadRequest {
		t.Fatalf("no items: status %d, want 400", code)
	}
	if _, page := e.history(t, "alice", 1); len(page.Receipts) != 0 {
		t.Fatalf("receipts = %+v after refused DELIVERED, want none", page.Receipts)
	}
	if code := post(t, srv.URL, "/delivered", "bob", "pc", delivered(pairs[:2*proto.MaxDeliveredItems]...), nil); code != http.StatusNoContent {
		t.Fatalf("50 items: status %d, want 204", code)
	}
}

// TestDeliveredWritesNoUpdate (F2a): DELIVERED writes nothing to any pts log.
func TestDeliveredWritesNoUpdate(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	resetBobCursors(t, e)
	srv, _ := e.startCore(t, "core-1")
	postSend(t, srv.URL, "alice", "phone", 2, proto.SendItem{ClientMsgID: "nu-1", Body: "hi"}, nil)
	count := func() (n int64) {
		must(t, sqlConn(t).QueryRow(ctx, `SELECT count(*) FROM user_updates`).Scan(&n))
		return n
	}
	before := count()
	if code := post(t, srv.URL, "/delivered", "bob", "pc", delivered(2, 1), nil); code != http.StatusNoContent {
		t.Fatalf("delivered status %d", code)
	}
	if after := count(); after != before {
		t.Fatalf("user_updates %d → %d: DELIVERED wrote to a log", before, after)
	}
}

// TestReceiptCarriesReadAt (v1/3, R4): carol's READ reaches alice as a RECEIPT with read_at (the
// server time read_id moved), and the history snapshot has it too, live from Redis and, after a
// Redis flush, from conv_members.read_at.
func TestReceiptCarriesReadAt(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	resetMember(t, 2, "carol")
	flusher := appchat.NewCursorFlusher(e.st, time.Hour)
	srv, _, _ := e.startCoreConf(t, "core-1", func(c *corewire.Config) { c.Cursors = flusher })
	must(t, e.reg.Register(ctx, "alice", "pc", "cs-a"))
	toAlice := subscribe(t, e, "cs-a")
	postSend(t, srv.URL, "alice", "phone", 2, proto.SendItem{ClientMsgID: "ra-1", Body: "hi"}, nil)
	before := time.Now().UnixMilli()
	post(t, srv.URL, "/read", "carol", "pc", proto.ReadMsg{ConvID: 2, UpTo: 1}, nil)
	rc := nextReceipt(t, toAlice, 3*time.Second)
	if rc == nil || rc.ReadID != 1 || rc.DeliveredID != 1 || rc.ReadAt < before || rc.ReadAt > time.Now().UnixMilli() {
		t.Fatalf("receipt = %+v, want carol read 1 with read_at now", rc)
	}
	_, page := e.history(t, "alice", 2)
	if len(page.Receipts) != 1 || page.Receipts[0] != *rc {
		t.Fatalf("live snapshot = %+v, want %+v", page.Receipts, *rc)
	}
	must(t, flusher.Flush(ctx))
	must(t, e.rdb.FlushDB(ctx).Err())
	_, page = e.history(t, "alice", 2)
	if len(page.Receipts) != 1 || page.Receipts[0] != *rc {
		t.Fatalf("Postgres snapshot = %+v, want %+v", page.Receipts, *rc)
	}
}

// TestHistoryReceiptsRenamed (v1/3, ERD names): the receipts of a history page are named
// delivered_id / read_id / read_at on the wire, never delivered_seq / read_seq.
func TestHistoryReceiptsRenamed(t *testing.T) {
	e := newEnv(t)
	resetMember(t, 2, "carol")
	srv, _ := e.startCore(t, "core-1")
	postSend(t, srv.URL, "alice", "phone", 2, proto.SendItem{ClientMsgID: "hr-1", Body: "hi"}, nil)
	post(t, srv.URL, "/read", "carol", "pc", proto.ReadMsg{ConvID: 2, UpTo: 1}, nil)
	h := corewire.NewDifference(corewire.DifferenceConfig{Store: e.st, Redis: e.rdb})
	req := httptest.NewRequest(http.MethodGet, "/history?conv_id=2", nil)
	req.Header.Set(httpchat.HeaderUser, "alice")
	req.Header.Set(httpchat.HeaderDevice, "any")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	body := rec.Body.String()
	for _, want := range []string{`"delivered_id":1`, `"read_id":1`, `"read_at":`} {
		if !strings.Contains(body, want) {
			t.Fatalf("history = %s, want %s", body, want)
		}
	}
	if strings.Contains(body, "_seq\":") && (strings.Contains(body, "delivered_seq") || strings.Contains(body, "read_seq")) {
		t.Fatalf("history still names the old cursors: %s", body)
	}
}
