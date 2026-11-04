package sequencer

import (
	"context"
	"fmt"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/store"
	"github.com/huydang/backend/internal/testenv"
)

// TestConcurrentAppendsGetDenseSeq covers Review Focus #3: 50 people in a group hit Enter at
// the same moment. Every message must get a distinct seq, and together they must be exactly
// 1..50 with no gap (a gap would make every client think it missed a message and SYNC).
func TestConcurrentAppendsGetDenseSeq(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	seq := New(st)

	const n = 50
	var wg sync.WaitGroup
	var mu sync.Mutex
	var got []int64
	for i := range n {
		wg.Go(func() {
			m, _, err := seq.Append(ctx, 1, store.NewMessage{ConvID: 1, SenderUser: "alice",
				SenderDevice: "phone", ClientMsgID: fmt.Sprintf("c-%d", i), Body: "hi"})
			if err != nil {
				t.Error(err)
				return
			}
			mu.Lock()
			got = append(got, m.Seq)
			mu.Unlock()
		})
	}
	wg.Wait()
	sort.Slice(got, func(a, b int) bool { return got[a] < got[b] })
	for i, s := range got {
		if s != int64(i+1) {
			t.Fatalf("seqs = %v, want 1..%d", got, n)
		}
	}
	if len(got) != n {
		t.Fatalf("got %d seqs, want %d", len(got), n)
	}
}

// TestSequencerResumesFromLog: after a failover the new owner has an empty cache. It must
// continue from the Log's max seq, not restart at 1.
func TestSequencerResumesFromLog(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	in := store.NewMessage{ConvID: 1, SenderUser: "alice", SenderDevice: "phone", Body: "hi"}

	in.ClientMsgID = "a"
	if _, _, err := New(st).Append(ctx, 1, in); err != nil {
		t.Fatal(err)
	}
	in.ClientMsgID = "b"
	m, _, err := New(st).Append(ctx, 2, in)
	if err != nil {
		t.Fatal(err)
	}
	if m.Seq != 2 {
		t.Fatalf("new owner wrote seq %d, want 2", m.Seq)
	}
}

// TestEvictIdle (ZL-M6, audit P4): the per-conversation counters used to live forever. An idle
// one is evicted, and the next Append reloads it from the Log and continues the sequence.
func TestEvictIdle(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	s := New(st)
	in := func(id string) store.NewMessage {
		return store.NewMessage{ConvID: 1, SenderUser: "alice", SenderDevice: "phone", ClientMsgID: id, Body: "x"}
	}
	if _, _, err := s.Append(ctx, 1, in("e-1")); err != nil {
		t.Fatal(err)
	}
	if n := s.EvictIdle(time.Hour); n != 0 {
		t.Fatalf("evicted %d busy counters", n)
	}
	if n := s.EvictIdle(0); n != 1 || len(s.convs) != 0 {
		t.Fatalf("evicted %d, %d left; want 1, 0", n, len(s.convs))
	}
	m, _, err := s.Append(ctx, 1, in("e-2"))
	if err != nil || m.Seq != 2 {
		t.Fatalf("after eviction: seq %d (%v), want 2", m.Seq, err)
	}
}
