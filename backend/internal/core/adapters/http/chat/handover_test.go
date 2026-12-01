package chat_test

import (
	"context"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// TestHandoverUnderLoad (ZL-M6 WP2): partitions move from core-1 to core-2 (core-2 joins and
// takes its fair share) and back (core-2 stops gracefully) while four senders hammer four
// conversations, two of them on partitions that move. Rebalancing must only ever cost retries:
// every conversation ends with seqs 1..N, no gap, no duplicate, every message exactly once.
func TestHandoverUnderLoad(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	// Conversations 9 and 10 sit on partitions core-1 hands to core-2 (the highest ones go first).
	if _, err := conn.Exec(ctx, `INSERT INTO conv_members VALUES (9,'alice'),(9,'bob'),(10,'alice'),(10,'bob') ON CONFLICT DO NOTHING`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Exec(context.Background(), `DELETE FROM conv_members WHERE conv_id IN (9, 10)`) })

	srv1, l1 := e.startCore(t, "core-1")
	srv2, l2 := e.startCore(t, "core-2")
	l1.Tick(ctx)

	const perConv = 100
	convs := []int64{1, 2, 9, 10}
	var wg sync.WaitGroup
	for _, conv := range convs {
		base := srv1.URL // core-1 forwards to core-2 for the partitions core-2 owns
		wg.Go(func() {
			for n := range perConv {
				in := proto.SendMsg{ConvID: conv, ClientMsgID: fmt.Sprintf("h-%d-%d", conv, n), Body: "x"}
				deadline := time.Now().Add(20 * time.Second)
				for post(t, base, "/send", "alice", "phone", in, nil) != http.StatusOK {
					if time.Now().After(deadline) {
						t.Errorf("conv %d message %d never committed", conv, n)
						return
					}
					time.Sleep(20 * time.Millisecond)
				}
				time.Sleep(5 * time.Millisecond) // keep sending across both moves
			}
		})
	}
	stop := make(chan struct{})
	var moved atomic.Bool
	ticks := sync.WaitGroup{}
	ticks.Go(func() {
		for phase := 0; ; phase++ {
			select {
			case <-stop:
				return
			case <-time.After(30 * time.Millisecond):
			}
			l1.Tick(ctx)
			switch {
			case phase < 8:
				l2.Tick(ctx) // core-2 joins: 8 partitions move to it
			case phase == 8:
				// and stops gracefully, in main's order: HTTP first, then the leases. They move back.
				srv2.Close()
				l2.Release(ctx)
				moved.Store(true)
			}
		}
	})
	wg.Wait()
	close(stop)
	ticks.Wait()
	if !moved.Load() {
		t.Fatal("the senders finished before core-2 handed its partitions back; the test proved only half")
	}
	l1.Tick(ctx)
	if n := len(l1.Held()); n != 16 {
		t.Fatalf("core-1 holds %d partitions after core-2 left, want 16", n)
	}

	for _, conv := range convs {
		var n, maxSeq, ids int64
		if err := conn.QueryRow(ctx, `SELECT count(*), COALESCE(max(server_id),0), count(DISTINCT client_msg_id) FROM messages WHERE conv_id = $1`, conv).
			Scan(&n, &maxSeq, &ids); err != nil {
			t.Fatal(err)
		}
		if n != perConv || maxSeq != perConv || ids != perConv {
			t.Errorf("conv %d: %d rows, max seq %d, %d distinct ids; want %d of each", conv, n, maxSeq, ids, perConv)
		}
	}
}
