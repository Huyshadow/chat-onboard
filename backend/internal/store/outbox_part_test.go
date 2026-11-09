package store

import (
	"context"
	"fmt"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
)

// put appends one message for conv (partition conv%16) from alice's phone.
func put(t *testing.T, st *Store, conv, seq int64) {
	t.Helper()
	_, _, err := st.Append(context.Background(), NewMessage{ConvID: conv, Seq: seq, Epoch: 1, Partition: int(conv % 16),
		SenderUser: "alice", SenderDevice: "phone", ClientMsgID: fmt.Sprintf("p-%d-%d", conv, seq), Body: "hi"})
	if err != nil {
		t.Fatal(err)
	}
}

// keys lists (conv, event_seq) of msgs for easy comparison: the outbox is keyed by the event.
func keys(msgs []proto.Message) []OutboxKey {
	out := make([]OutboxKey, len(msgs))
	for i, m := range msgs {
		out[i] = OutboxKey{ConvID: m.ConvID, EventSeq: m.EventSeq}
	}
	return out
}

// TestOutboxPartitionOrder (D9): one partition's rows, ordered by (conv_id, event_seq), nothing from
// other partitions. conv 17 shares partition 1 with conv 1.
func TestOutboxPartitionOrder(t *testing.T) {
	st := open(t)
	put(t, st, 17, 1)
	put(t, st, 1, 1)
	put(t, st, 1, 2)
	put(t, st, 2, 1)
	got, err := st.OutboxPartition(context.Background(), 1, 10)
	if err != nil {
		t.Fatal(err)
	}
	want := []OutboxKey{{1, 1}, {1, 2}, {17, 1}}
	if fmt.Sprint(keys(got)) != fmt.Sprint(want) || got[0].Body != "hi" {
		t.Fatalf("partition 1 = %v, want %v", keys(got), want)
	}
	if got, _ := st.OutboxPartition(context.Background(), 1, 2); len(got) != 2 {
		t.Fatalf("limit 2 returned %d rows", len(got))
	}
}

// TestOutboxPartitionIgnoresBackoff: rows the sweeper backed off (attempts, next_try in the
// future) are still listed; OutboxPartition shows what is in the outbox, not what is due.
func TestOutboxPartitionIgnoresBackoff(t *testing.T) {
	st := open(t)
	put(t, st, 1, 1)
	exec(t, `UPDATE outbox SET attempts = 5, next_try = now() + interval '1 hour'`)
	got, err := st.OutboxPartition(context.Background(), 1, 10)
	if err != nil || len(got) != 1 {
		t.Fatalf("backed-off row: %v, %v; want it returned", keys(got), err)
	}
}

// TestDeleteOutbox: deletes exactly the given rows; deleting again, or nothing, is a no-op.
func TestDeleteOutbox(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	put(t, st, 1, 1)
	put(t, st, 1, 2)
	put(t, st, 17, 1)
	del := []OutboxKey{{1, 1}, {17, 1}}
	if err := st.DeleteOutbox(ctx, del); err != nil {
		t.Fatal(err)
	}
	if err := st.DeleteOutbox(ctx, del); err != nil {
		t.Fatalf("second delete: %v", err)
	}
	if err := st.DeleteOutbox(ctx, nil); err != nil {
		t.Fatalf("empty delete: %v", err)
	}
	got, _ := st.OutboxPartition(ctx, 1, 10)
	if fmt.Sprint(keys(got)) != fmt.Sprint([]OutboxKey{{1, 2}}) {
		t.Fatalf("left = %v, want [{1 2}]", keys(got))
	}
	if n, err := st.OutboxSize(ctx); err != nil || n != 1 {
		t.Fatalf("OutboxSize = %d, %v; want 1", n, err)
	}
}
