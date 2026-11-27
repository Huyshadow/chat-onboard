package chat_test

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/core/adapters/postgres"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/testenv"
)

// fakeAppender is a MessageAppender that keeps its "log" in memory and counts MaxSeq calls, so
// the Sequencer can be tested without a database.
type fakeAppender struct {
	mu       sync.Mutex
	log      map[int64]int64 // conv -> highest stored seq
	maxCalls int
	failNext bool
	dupNext  bool
	attempts []int64 // the seq the Sequencer proposed on each Append
}

func (f *fakeAppender) MaxSeq(_ context.Context, convID int64) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.maxCalls++
	return f.log[convID], nil
}

func (f *fakeAppender) AppendBatch(_ context.Context, ms []chat.NewMessage) ([]chat.BatchItem, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.attempts = append(f.attempts, ms[0].ServerID)
	if f.failNext {
		f.failNext = false
		return nil, errors.New("boom")
	}
	out := make([]chat.BatchItem, len(ms))
	next := ms[0].ServerID
	for i, m := range ms {
		if f.dupNext {
			f.dupNext = false
			out[i] = chat.BatchItem{Status: chat.ItemDup, Msg: chat.Message{ConvID: m.ConvID, ServerID: f.log[m.ConvID]}}
			continue
		}
		f.log[m.ConvID] = next
		out[i] = chat.BatchItem{Status: chat.ItemOK, Msg: chat.Message{ConvID: m.ConvID, ServerID: next}}
		next++
	}
	return out, nil
}

// TestSequencerAppendBatchContiguous (spec §6.1): a batch is numbered last+1.. in order; the
// counter moves past the items the store wrote (a dup inside takes none), and the next batch
// continues right after them.
func TestSequencerAppendBatchContiguous(t *testing.T) {
	ctx := context.Background()
	f := &fakeAppender{log: map[int64]int64{1: 4}}
	s := appchat.NewSequencer(f)
	b := func(ids ...string) []chat.NewMessage {
		out := make([]chat.NewMessage, len(ids))
		for i, id := range ids {
			out[i] = chat.NewMessage{ConvID: 1, SenderUser: "alice", SenderDevice: "phone", ClientMsgID: id, Body: "x"}
		}
		return out
	}
	f.dupNext = true
	items, err := s.AppendBatch(ctx, 3, b("dup", "a", "b"))
	if err != nil {
		t.Fatal(err)
	}
	if items[0].Status != chat.ItemDup || items[1].Msg.ServerID != 5 || items[2].Msg.ServerID != 6 {
		t.Fatalf("items = %+v, want dup then 5, 6", items)
	}
	if _, err := s.AppendBatch(ctx, 3, b("c")); err != nil {
		t.Fatal(err)
	}
	if want := []int64{5, 7}; fmt.Sprint(f.attempts) != fmt.Sprint(want) {
		t.Fatalf("proposed first ids = %v, want %v", f.attempts, want)
	}
}

// TestSequencerUsesAppenderPort pins the Sequencer's rules through the port alone: one lazy
// MaxSeq per conversation, a dense seq under concurrency, the cache dropped on any error, and no
// advance on a duplicate.
func TestSequencerUsesAppenderPort(t *testing.T) {
	ctx := context.Background()
	in := func(id string) chat.NewMessage {
		return chat.NewMessage{ConvID: 1, SenderUser: "alice", SenderDevice: "phone", ClientMsgID: id, Body: "x"}
	}

	t.Run("concurrent appends get seq 1 and 2", func(t *testing.T) {
		f := &fakeAppender{log: map[int64]int64{}}
		s := appchat.NewSequencer(f)
		var wg sync.WaitGroup
		var mu sync.Mutex
		var got []int64
		for _, id := range []string{"a", "b"} {
			wg.Go(func() {
				m, _, err := s.Append(ctx, 1, in(id))
				if err != nil {
					t.Error(err)
					return
				}
				mu.Lock()
				got = append(got, m.ServerID)
				mu.Unlock()
			})
		}
		wg.Wait()
		sort.Slice(got, func(a, b int) bool { return got[a] < got[b] })
		if len(got) != 2 || got[0] != 1 || got[1] != 2 {
			t.Fatalf("seqs = %v, want [1 2]", got)
		}
		if f.maxCalls != 1 {
			t.Fatalf("MaxSeq called %d times, want once (lazy load)", f.maxCalls)
		}
	})

	t.Run("an error resets the cache", func(t *testing.T) {
		f := &fakeAppender{log: map[int64]int64{}}
		s := appchat.NewSequencer(f)
		if _, _, err := s.Append(ctx, 1, in("a")); err != nil {
			t.Fatal(err)
		}
		f.failNext = true
		if _, _, err := s.Append(ctx, 1, in("b")); err == nil {
			t.Fatal("want the append error")
		}
		m, _, err := s.Append(ctx, 1, in("c"))
		if err != nil || m.ServerID != 2 {
			t.Fatalf("after the error: seq %d (%v), want 2 from a fresh MaxSeq", m.ServerID, err)
		}
		if f.maxCalls != 2 {
			t.Fatalf("MaxSeq called %d times, want 2 (once more after the error)", f.maxCalls)
		}
	})

	t.Run("a duplicate does not advance the sequence", func(t *testing.T) {
		f := &fakeAppender{log: map[int64]int64{1: 1}}
		s := appchat.NewSequencer(f)
		f.dupNext = true
		m, dup, err := s.Append(ctx, 1, in("a"))
		if err != nil || !dup || m.ServerID != 1 {
			t.Fatalf("duplicate: seq %d dup %v err %v, want the original seq 1 as dup", m.ServerID, dup, err)
		}
		if _, _, err := s.Append(ctx, 1, in("b")); err != nil {
			t.Fatal(err)
		}
		if len(f.attempts) != 2 || f.attempts[0] != 2 || f.attempts[1] != 2 {
			t.Fatalf("proposed seqs = %v, want [2 2]: the duplicate must not have advanced the counter", f.attempts)
		}
	})
}

// TestSequencerResumesFromLog: after a failover the new owner has an empty cache. It must
// continue from the Log's max seq, not restart at 1.
func TestSequencerResumesFromLog(t *testing.T) {
	ctx := context.Background()
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	in := chat.NewMessage{ConvID: 1, SenderUser: "alice", SenderDevice: "phone", Body: "hi"}

	in.ClientMsgID = "a"
	if _, _, err := appchat.NewSequencer(postgres.NewMessages(st)).Append(ctx, 1, in); err != nil {
		t.Fatal(err)
	}
	in.ClientMsgID = "b"
	m, _, err := appchat.NewSequencer(postgres.NewMessages(st)).Append(ctx, 2, in)
	if err != nil {
		t.Fatal(err)
	}
	if m.ServerID != 2 {
		t.Fatalf("new owner wrote seq %d, want 2", m.ServerID)
	}
}

// TestEvictIdle (ZL-M6, audit P4): the per-conversation counters used to live forever. An idle
// one is evicted, and the next Append reloads it from the Log and continues the sequence.
func TestEvictIdle(t *testing.T) {
	ctx := context.Background()
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	s := appchat.NewSequencer(postgres.NewMessages(st))
	in := func(id string) chat.NewMessage {
		return chat.NewMessage{ConvID: 1, SenderUser: "alice", SenderDevice: "phone", ClientMsgID: id, Body: "x"}
	}
	if _, _, err := s.Append(ctx, 1, in("e-1")); err != nil {
		t.Fatal(err)
	}
	if n := s.EvictIdle(time.Hour); n != 0 {
		t.Fatalf("evicted %d busy counters", n)
	}
	if n := s.EvictIdle(0); n != 1 || s.CachedCount() != 0 {
		t.Fatalf("evicted %d, %d left; want 1, 0", n, s.CachedCount())
	}
	m, _, err := s.Append(ctx, 1, in("e-2"))
	if err != nil || m.ServerID != 2 {
		t.Fatalf("after eviction: seq %d (%v), want 2", m.ServerID, err)
	}
}

// TestForgetDropsOnlyThatPartition: a core that lost partition p must drop p's cached counters
// (someone else wrote meanwhile) but keep the other partitions' counters.
func TestForgetDropsOnlyThatPartition(t *testing.T) {
	ctx := context.Background()
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	s := appchat.NewSequencer(postgres.NewMessages(st))
	for _, conv := range []int64{1, 2} {
		in := chat.NewMessage{ConvID: conv, SenderUser: "alice", SenderDevice: "phone", ClientMsgID: fmt.Sprint("f-", conv), Body: "x"}
		if _, _, err := s.Append(ctx, conv, in); err != nil {
			t.Fatal(err)
		}
	}
	s.Forget(conversation.PartitionOf(1))
	if s.Cached(1) {
		t.Fatal("Forget left the counter of a conversation in the forgotten partition")
	}
	if !s.Cached(2) {
		t.Fatal("Forget dropped a counter of another partition")
	}
}

// TestRunEvictionEvictsIdleThenStops: the background loop must evict an idle conversation's
// counter by itself (the map used to grow forever) and stop when ctx ends.
func TestRunEvictionEvictsIdleThenStops(t *testing.T) {
	ctx := context.Background()
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	s := appchat.NewSequencer(postgres.NewMessages(st))
	in := chat.NewMessage{ConvID: 1, SenderUser: "alice", SenderDevice: "phone", ClientMsgID: "r", Body: "x"}
	if _, _, err := s.Append(ctx, 1, in); err != nil {
		t.Fatal(err)
	}
	rctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { defer close(done); s.RunEviction(rctx, 100*time.Millisecond) }()
	testenv.Eventually(t, 10*time.Second, "the idle counter to be evicted", func() bool {
		return s.CachedCount() == 0
	})
	cancel()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("RunEviction did not return after cancel")
	}
}
