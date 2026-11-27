package chat_test

import (
	"context"
	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/jackc/pgx/v5"
	"net/http"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/testenv"
)

// TestFanoutSpillsWhenFull (ZL-M6 WP4, audit P5): with every bulkhead slot busy (Redis slow),
// a send must still be ACKed, must not start another goroutine, and must leave its outbox row
// for the sweeper: the durable path delivers it, so the bulkhead loses nothing.
func TestFanoutSpillsWhenFull(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _, rt := e.startCoreConf(t, "core-1", func(c *corewire.Config) { c.MaxFanouts = 1 })
	release := make(chan struct{})
	if !rt.Scheduler().Background(func(context.Context) { <-release }) {
		t.Fatal("the only slot was not free")
	}
	defer close(release)
	spilled := metrics.FanoutSpilled.Value()
	var ack proto.AckMsg
	if code := post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "b-1", Body: "x"}, &ack); code != http.StatusOK {
		t.Fatalf("send with a full bulkhead = %d, want 200", code)
	}
	if metrics.FanoutSpilled.Value()-spilled != 1 {
		t.Fatal("the spill was not counted")
	}
	pg, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer pg.Close(ctx)
	var rows []int64
	res, err := pg.Query(ctx, `SELECT server_id FROM outbox WHERE part = 1 ORDER BY conv_id, server_id`)
	if err == nil {
		rows, err = pgx.CollectRows(res, pgx.RowTo[int64])
	}
	if err != nil || len(rows) != 1 || rows[0] != ack.ServerID {
		t.Fatalf("outbox = %+v (%v), want the spilled message for the sweeper", rows, err)
	}
}

// TestNoBackgroundAfterWait (ZL-M6, audit shutdown (b)): once Wait has started, a handler that
// outlived the HTTP drain can't add background work; sync.WaitGroup forbids Add during Wait.
func TestNoBackgroundAfterWait(t *testing.T) {
	e := newEnv(t)
	_, _, rt := e.startCoreConf(t, "core-1", func(*corewire.Config) {})
	rt.Wait()
	if rt.Scheduler().Background(func(context.Context) {}) {
		t.Fatal("background job started after Wait")
	}
}

// TestReceiptsHaveTheirOwnBulkhead (found by `chat sim`, 1000 users): receipts and fan-outs used
// to share one bulkhead and the same Postgres pool. In a 200-member group every message brings
// back ~200 DELIVERED and ~120 READ, each one a receipt job with a SendersIn query, against ONE
// fan-out per message. The receipts filled the slots and the 8 pool connections, SENDs waited
// for a connection past the CS's 5s timeout, and the cluster collapsed at 180 msg/s (ACK p99
// 73s, 54% availability). Each kind of work now has its own bulkhead: a full fan-out bulkhead
// no longer silences receipts, and (below) a full receipt bulkhead never spills a message.
func TestReceiptsHaveTheirOwnBulkhead(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _, rt := e.startCoreConf(t, "core-1", func(c *corewire.Config) { c.MaxFanouts = 1; c.MaxReceipts = 1 })
	must(t, e.reg.Register(ctx, "alice", "pc", "cs-a"))
	toAlice := subscribe(t, e, "cs-a")
	post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 2, ClientMsgID: "rb-1", Body: "hi"}, nil)
	// The send took the only fan-out slot before its ACK; wait for that fan-out to end and free it.
	// (A fixed sleep was not enough on a loaded run: v1 fan-out also reads every target's pts.)
	testenv.Eventually(t, 3*time.Second, "the first send's fan-out to end", func() bool { return rt.Scheduler().FanoutsRunning() == 0 })

	release, releaseFanout := make(chan struct{}), make(chan struct{})
	defer close(release)
	fanoutDone := make(chan struct{})
	if !rt.Scheduler().Background(func(context.Context) { <-releaseFanout; close(fanoutDone) }) {
		t.Fatal("the only fan-out slot was not free")
	}
	post(t, srv.URL, "/read", "carol", "pc", proto.ReadMsg{ConvID: 2, UpToSeq: 1}, nil)
	if rc := nextReceipt(t, toAlice, 3*time.Second); rc == nil || rc.ReadSeq != 1 {
		t.Fatalf("alice got %+v: a full fan-out bulkhead silenced carol's receipt", rc)
	}

	// carol's READ job can still hold its slot after alice has her receipt: the job frees it only once
	// DeliverReceipt returns, and alice's subscriber may read the PUBLISH before that.
	testenv.Eventually(t, 3*time.Second, "carol's receipt job to end", func() bool { return rt.Scheduler().ReceiptsRunning() == 0 })
	if !rt.Scheduler().ReceiptJob(func(context.Context) { <-release }) {
		t.Fatal("the only receipt slot was not free")
	}
	close(releaseFanout) // free the fan-out slot: only the receipt bulkhead is full now
	<-fanoutDone
	testenv.Eventually(t, time.Second, "the fan-out slot to be free", func() bool { return rt.Scheduler().FanoutsRunning() == 0 })
	spilled := metrics.FanoutSpilled.Value()
	if code := post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 2, ClientMsgID: "rb-2", Body: "again"}, nil); code != http.StatusOK {
		t.Fatalf("send = %d", code)
	}
	if metrics.FanoutSpilled.Value() != spilled {
		t.Fatal("a full receipt bulkhead spilled a message's fan-out")
	}
}
