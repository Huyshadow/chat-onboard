package postgres

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/platform/snowflake"
)

// TestSaveWritesTasksInSameTx: the message and one fanout_tasks row per target partition commit
// together, so there is no moment where a message exists but nobody knows to deliver it.
func TestSaveWritesTasksInSameTx(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	got, dup, err := st.Save(ctx, msg("c-1"), 1001, []int{3, 7})
	if err != nil || dup {
		t.Fatalf("save: dup=%v err=%v", dup, err)
	}
	if got.ServerID != 1001 || got.ClientMsgID != "c-1" || got.Sender != "alice" {
		t.Fatalf("saved %+v", got)
	}
	if n := count(t, st, `SELECT count(*) FROM messages`); n != 1 {
		t.Fatalf("%d message rows, want 1", n)
	}
	if n := count(t, st, `SELECT count(*) FROM fanout_tasks WHERE server_id = 1001 AND kind = 'msg' AND part IN (3, 7)`); n != 2 {
		t.Fatalf("%d fanout_tasks rows, want 2", n)
	}
}

// TestSaveTSIsSnowflakeTime: a message's ts is the ms its Snowflake was minted at, so every
// device shows the same time and no clock column is needed.
func TestSaveTSIsSnowflakeTime(t *testing.T) {
	st := open(t)
	id := int64(5<<12 | 1<<8) // ms 5 after the epoch, node 1, seq 0
	if got := save(t, st, msg("c-ts"), id); got.TS != snowflake.Time(id) {
		t.Fatalf("ts = %d, want %d", got.TS, snowflake.Time(id))
	}
}

// TestSaveDedupeReturnsOldID covers the lost ACK: the client resends the same client_msg_id and
// the server minted a new id for the retry. The store must answer with the ORIGINAL row and add
// neither a row nor fan-out tasks (ACK_BATCH DUP).
func TestSaveDedupeReturnsOldID(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	first, _, err := st.Save(ctx, msg("c-1"), 1001, []int{3})
	must(t, err)
	again, dup, err := st.Save(ctx, msg("c-1"), 2002, []int{3})
	if err != nil || !dup {
		t.Fatalf("retry: dup=%v err=%v, want dup", dup, err)
	}
	if again.ServerID != first.ServerID {
		t.Fatalf("retry returned server_id %d, want the original %d", again.ServerID, first.ServerID)
	}
	if n := count(t, st, `SELECT count(*) FROM messages`); n != 1 {
		t.Fatalf("%d message rows, want 1", n)
	}
	if n := count(t, st, `SELECT count(*) FROM fanout_tasks`); n != 1 {
		t.Fatalf("%d fanout_tasks rows, want 1 (the dup adds none)", n)
	}
}

// TestDedupeIsPerUser (review finding #1): device names like "phone" are not unique across
// users. bob/phone reusing alice/phone's client id must create bob's own message, not
// return alice's row (which would lose bob's message AND leak a conversation he isn't in).
func TestDedupeIsPerUser(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	save(t, st, msg("1"), 1001)
	bob := chat.NewMessage{ConvID: 2, SenderUser: "bob", SenderDevice: "phone", ClientMsgID: "1", Body: "hey"}
	got, dup, err := st.Save(ctx, bob, 1002, nil)
	if err != nil || dup || got.ConvID != 2 || got.Sender != "bob" {
		t.Fatalf("bob save = %+v dup=%v err=%v, want a new conv-2 row", got, dup, err)
	}
}

// TestDedupeRejectsIDReuseAcrossConvs: the same device reusing one client id for a different
// conversation is a client bug. Answering with the other conversation's ACK would mark the
// wrong pending row sent, so refuse instead.
func TestDedupeRejectsIDReuseAcrossConvs(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	save(t, st, msg("x"), 1001)
	other := msg("x")
	other.ConvID = 2
	if _, _, err := st.Save(ctx, other, 1002, nil); !errors.Is(err, chat.ErrIDReused) {
		t.Fatalf("err = %v, want ErrIDReused", err)
	}
}

// TestConcurrentSavesOfOneMessage: two cores take the same retry at once (the client resent to a
// second CS). Exactly one row and one set of tasks; both answers name the same server_id.
func TestConcurrentSavesOfOneMessage(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	var wg sync.WaitGroup
	ids := make([]int64, 8)
	for i := range ids {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			m, _, err := st.Save(ctx, msg("race"), int64(5000+i), []int{1})
			if err != nil {
				t.Error(err)
				return
			}
			ids[i] = m.ServerID
		}(i)
	}
	wg.Wait()
	for _, id := range ids[1:] {
		if id != ids[0] {
			t.Fatalf("answers name different server_ids: %v", ids)
		}
	}
	if n := count(t, st, `SELECT count(*) FROM fanout_tasks`); n != 1 {
		t.Fatalf("%d fanout_tasks rows, want 1", n)
	}
}

// TestHistoryPaging: SYNC_BATCH pages a conversation newest first by server_id, below a bound.
func TestHistoryPaging(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	for i := int64(1); i <= 5; i++ {
		save(t, st, msg(fmt.Sprint("h-", i)), 100*i)
	}
	page, more, err := st.History(ctx, 1, 0, 2)
	if err != nil || !more || len(page) != 2 || page[0].ServerID != 500 || page[1].ServerID != 400 {
		t.Fatalf("first page = %v more=%v err=%v, want [500 400] more", serverIDs(page), more, err)
	}
	page, more, err = st.History(ctx, 1, 400, 10)
	if err != nil || more || len(page) != 3 || page[0].ServerID != 300 || page[2].ServerID != 100 {
		t.Fatalf("second page = %v more=%v err=%v, want [300 200 100] no more", serverIDs(page), more, err)
	}
}

func serverIDs(ms []chat.Message) []int64 {
	out := make([]int64, len(ms))
	for i, m := range ms {
		out[i] = m.ServerID
	}
	return out
}

// TestLastServerID: the receipt clamp reads the newest server_id of a conversation (0 when empty).
func TestLastServerID(t *testing.T) {
	st := open(t)
	if n, err := st.LastServerID(context.Background(), 1); err != nil || n != 0 {
		t.Fatalf("empty conv: %d, %v; want 0", n, err)
	}
	save(t, st, msg("a"), 300)
	save(t, st, msg("b"), 200)
	if n, err := st.LastServerID(context.Background(), 1); err != nil || n != 300 {
		t.Fatalf("LastServerID = %d, %v; want 300", n, err)
	}
}
