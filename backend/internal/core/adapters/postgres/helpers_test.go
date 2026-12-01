package postgres

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// fixture is one test's pool on a freshly reset database plus the Conversation Log over it, so a
// test reads like the store test it came from: st.Append, st.MaxSeq, st.PartitionEpoch.
type fixture struct {
	*Pool
	*Messages
}

// open gives each test a Pool on a freshly reset database.
func open(t *testing.T) fixture {
	t.Helper()
	pool, err := Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return fixture{Pool: pool, Messages: NewMessages(pool)}
}

// msg builds a NewMessage for conv 1 / partition 1 from alice's phone.
func msg(seq, epoch int64, clientID string) chat.NewMessage {
	return chat.NewMessage{ConvID: 1, ServerID: seq, Epoch: epoch, Partition: 1,
		SenderUser: "alice", SenderDevice: "phone", ClientMsgID: clientID, Body: "hi"}
}

// dmsg is msg with a per-device sequence number.
func dmsg(seq, devSeq int64, clientID string) chat.NewMessage {
	m := msg(seq, 1, clientID)
	m.DevSeq = devSeq
	return m
}

// recall builds alice's (phone) recall of seq ref in conv 1, to be stored at seq.
func recall(seq, ref int64, clientID string) chat.NewMessage {
	m := msg(seq, 1, clientID)
	m.Body, m.Kind, m.RefSeq = "", proto.KindRecall, ref
	return m
}

// must fails the test on error.
func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// age moves every outbox row back in time, as if its core died that long ago. It uses
// testenv.URL, not PGURL: PGURL would reset the database and erase the rows to age.
func age(t *testing.T, d time.Duration) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, `UPDATE outbox SET created_at = created_at - $1::interval`, d.String()); err != nil {
		t.Fatal(err)
	}
}

// exec runs one SQL statement on the test database without resetting it.
func exec(t *testing.T, sql string) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, sql); err != nil {
		t.Fatal(err)
	}
}

// outboxPartition lists up to limit outbox rows of partition p ordered by (conv_id, seq), without
// row locks and ignoring attempts/next_try (they belong to the sweeper). It is what the legacy
// store.OutboxPartition showed these tests; no production code calls that any more, so the query
// lives with the tests.
func outboxPartition(st fixture, p, limit int) ([]OutboxKey, error) {
	rows, err := st.pgx.Query(context.Background(),
		`SELECT conv_id, event_seq FROM outbox WHERE part = $1 ORDER BY conv_id, event_seq LIMIT $2`, p, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (OutboxKey, error) {
		var k OutboxKey
		err := r.Scan(&k.ConvID, &k.EventSeq)
		return k, err
	})
}

// put appends one message for conv (partition conv%16) from alice's phone.
func put(t *testing.T, st fixture, conv, seq int64) {
	t.Helper()
	_, _, err := st.Append(context.Background(), chat.NewMessage{ConvID: conv, ServerID: seq, Epoch: 1, Partition: int(conv % 16),
		SenderUser: "alice", SenderDevice: "phone", ClientMsgID: fmt.Sprintf("p-%d-%d", conv, seq), Body: "hi"})
	if err != nil {
		t.Fatal(err)
	}
}
