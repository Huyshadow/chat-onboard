package bus

import (
	"context"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/twmb/franz-go/pkg/kgo"
)

// TestReplayFiltersConvAndTime (D26): replay reads only the conversation's partition, keeps only
// its key, and --since skips older records.
func TestReplayFiltersConvAndTime(t *testing.T) {
	tp, brokers, adm := newTopics(t)
	ctx := context.Background()
	publish(t, brokers, tp, m(1, 1), m(17, 1), m(1, 2))
	waitRecords(t, brokers, adm, tp.Committed(), 3)
	var got []proto.Message
	n, err := Replay(ctx, brokers, adm, tp, 1, 0, func(_ *kgo.Record, msg proto.Message) { got = append(got, msg) })
	if err != nil || n != 2 || seqsOf(got) != "1#1 1#2" {
		t.Fatalf("replay = %d, %v, %s; want 1#1 1#2", n, err, seqsOf(got))
	}
	// The cut-off is a moment taken between the two batches, so --since is measured from it
	// rather than guessed: the old fixed "sleep 1.5s, then since=1s" failed whenever producing
	// and waiting for the second batch took longer than half a second. Record timestamps are
	// the producer's clock (CreateTime), the same clock as mid, so no broker skew is involved.
	time.Sleep(200 * time.Millisecond)
	mid := time.Now()
	time.Sleep(200 * time.Millisecond)
	publish(t, brokers, tp, m(1, 3))
	waitRecords(t, brokers, adm, tp.Committed(), 4)
	got = nil
	if n, err := Replay(ctx, brokers, adm, tp, 1, time.Since(mid), func(_ *kgo.Record, msg proto.Message) { got = append(got, msg) }); err != nil || n != 1 || got[0].Seq != 3 {
		t.Fatalf("replay --since mid = %d, %v, %s; want only 1#3", n, err, seqsOf(got))
	}
}
