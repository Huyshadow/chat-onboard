package reaction

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

// fakeStore answers a batch with canned results and counts its calls.
type fakeStore struct {
	FrameStore
	calls int
	res   []reaction.ItemResult
	err   error
}

func (f *fakeStore) ApplyBatch(context.Context, reaction.Actor, int64, []reaction.Item) ([]reaction.ItemResult, error) {
	f.calls++
	return f.res, f.err
}

type recorder struct {
	mu   sync.Mutex
	runs [][]chat.ReactPush
}

func (r *recorder) ScheduleReact(_ context.Context, rs ...chat.ReactPush) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.runs = append(r.runs, rs)
}

var alice = reaction.Actor{User: "alice", Device: "phone"}

func item(id string) reaction.Item {
	return reaction.Item{ClientReactID: id, ServerID: 1, ReactKey: "like", Op: reaction.OpAdd}
}

// TestApplyBatchSchedulesFanOutOncePerAppliedItem: one fan-out job per batch, holding only the
// items that were applied now, in order: a replayed id and a rejected item push nothing.
func TestApplyBatchSchedulesFanOutOncePerAppliedItem(t *testing.T) {
	st := &fakeStore{res: []reaction.ItemResult{
		{ClientReactID: "a", Item: item("a"), Status: reaction.StatusOK, Rev: 1, Pts: map[string]chat.UserPts{"alice": {Pts: 3, PtsCount: 1}}},
		{ClientReactID: "b", Item: item("b"), Status: reaction.StatusOK, Rev: 1, Replay: true},
		{ClientReactID: "c", Item: item("c"), Status: reaction.StatusRejected, Code: reaction.CodeLimit},
		{ClientReactID: "d", Item: item("d"), Status: reaction.StatusOK, Rev: 2},
	}}
	rec := &recorder{}
	s := NewService(Deps{Store: st, Fanout: rec})
	got, err := s.ApplyBatch(context.Background(), alice, 7, []reaction.Item{item("a"), item("b"), item("c"), item("d")})
	if err != nil || len(got) != 4 {
		t.Fatalf("ApplyBatch = %+v, %v", got, err)
	}
	if len(rec.runs) != 1 || len(rec.runs[0]) != 2 {
		t.Fatalf("fan-out runs = %+v, want one job of the 2 applied items", rec.runs)
	}
	p := rec.runs[0][0]
	if p.ConvID != 7 || p.React.ServerID != 1 || p.React.Rev != 1 || p.React.Op == nil || p.React.Op.ClientReactID != "a" ||
		p.React.Op.User != "alice" || p.React.Op.Device != "phone" || p.React.Op.Op != "add" || p.Pts["alice"].Pts != 3 {
		t.Fatalf("first push = %+v", p)
	}
	if rec.runs[0][1].React.Op.ClientReactID != "d" {
		t.Fatalf("second push = %+v, want item d", rec.runs[0][1])
	}
}

// TestApplyBatchRefusesMalformed: an empty or oversized batch, a bad item or a missing identity is
// a bad request and never reaches the store.
func TestApplyBatchRefusesMalformed(t *testing.T) {
	st := &fakeStore{}
	s := NewService(Deps{Store: st})
	big := make([]reaction.Item, reaction.MaxBatch+1)
	for i := range big {
		big[i] = item(string(rune('a' + i)))
	}
	for name, run := range map[string]func() error{
		"no items": func() error { _, err := s.ApplyBatch(context.Background(), alice, 7, nil); return err },
		"13 items": func() error { _, err := s.ApplyBatch(context.Background(), alice, 7, big); return err },
		"a bad item": func() error {
			_, err := s.ApplyBatch(context.Background(), alice, 7, []reaction.Item{{ClientReactID: "x"}})
			return err
		},
		"no device": func() error {
			_, err := s.ApplyBatch(context.Background(), reaction.Actor{User: "a"}, 7, []reaction.Item{item("a")})
			return err
		},
		"no conv": func() error {
			_, err := s.ApplyBatch(context.Background(), alice, 0, []reaction.Item{item("a")})
			return err
		},
	} {
		if err := run(); !errors.Is(err, ErrBadRequest) {
			t.Errorf("%s: err = %v, want ErrBadRequest", name, err)
		}
	}
	if st.calls != 0 {
		t.Fatalf("store called %d times for malformed batches", st.calls)
	}
}
