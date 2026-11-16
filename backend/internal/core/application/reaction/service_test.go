package reaction

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/huydang/backend/internal/domain/reaction"
)

func TestMemoryStoreContract(t *testing.T) {
	RunStoreContract(t, func(*testing.T) (FrameStore, StoreFixture) {
		m := NewMemoryStore(map[string]string{ReactLike: "like", ReactHeart: "heart"})
		return m, m
	})
}

type recorder struct {
	mu     sync.Mutex
	events []reaction.Event
}

func (r *recorder) ScheduleEvent(_ context.Context, e reaction.Event) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, e)
}

func newService() (*Service, *MemoryStore, *recorder) {
	m := NewMemoryStore(map[string]string{ReactLike: "like", ReactHeart: "heart"})
	m.AddMember(1, "alice")
	m.AddMember(1, "bob")
	m.AddMessage(1, 1)
	rec := &recorder{}
	return NewService(Deps{Store: m, Events: rec}), m, rec
}

var alice = reaction.Actor{User: "alice", Device: "phone"}

// TestApplySchedulesFanOutOncePerWrite: every committed event (no-op included) is handed to
// fan-out once; a replay or a refusal hands nothing.
func TestApplySchedulesFanOutOncePerWrite(t *testing.T) {
	s, _, rec := newService()
	ctx := context.Background()
	op := reaction.ReactOp{Kind: reaction.OpAdd, OpID: "o1", Conv: 1, Seq: 1, ReactID: ReactLike, Delta: 3}
	for range 2 {
		if _, err := s.Apply(ctx, alice, op); err != nil {
			t.Fatal(err)
		}
	}
	empty := reaction.ReactOp{Kind: reaction.OpClear, OpID: "o2", Conv: 1, Seq: 1}
	if d, _ := s.Apply(ctx, reaction.Actor{User: "bob", Device: "laptop"}, empty); d.Code != reaction.Noop {
		t.Fatalf("clear with nothing to clear = %s, want NOOP", d.Code)
	}
	unknown := reaction.ReactOp{Kind: reaction.OpAdd, OpID: "o3", Conv: 1, Seq: 9, ReactID: ReactLike, Delta: 1}
	if d, _ := s.Apply(ctx, alice, unknown); d.Code != reaction.UnknownMessage {
		t.Fatalf("add on a missing message = %s, want UNKNOWN_MESSAGE", d.Code)
	}
	if len(rec.events) != 2 || rec.events[0].OpID != "o1" || !rec.events[1].Noop {
		t.Fatalf("scheduled = %+v, want o1 then bob's no-op clear o2", rec.events)
	}
}

func TestApplyRefusesMalformedOps(t *testing.T) {
	s, _, rec := newService()
	_, err := s.Apply(context.Background(), alice, reaction.ReactOp{Kind: reaction.OpAdd, OpID: "o1", Conv: 1, Seq: 1, Delta: 1})
	if !errors.Is(err, ErrBadRequest) || len(rec.events) != 0 {
		t.Fatalf("add without react: err %v, events %d", err, len(rec.events))
	}
	_, err = s.Apply(context.Background(), alice, reaction.ReactOp{Kind: reaction.OpAdd, OpID: "o2", Conv: 1, Seq: 1, ReactID: ReactLike})
	if !errors.Is(err, ErrBadRequest) {
		t.Fatalf("add with no taps: err %v", err)
	}
}

func TestEventsAfterNeedsMembershipAndPages(t *testing.T) {
	s, m, _ := newService()
	ctx := context.Background()
	for i := int64(2); i <= 5; i++ {
		m.AddMessage(1, i)
	}
	if _, err := s.EventsAfter(ctx, reaction.Actor{User: "mallory", Device: "x"}, 1, 0, 0, 10); !errors.Is(err, ErrForbidden) {
		t.Fatalf("non-member: err %v, want ErrForbidden", err)
	}
	page, err := s.EventsAfter(ctx, alice, 1, 0, 0, 2)
	if err != nil || len(page.Events) != 2 || !page.HasMore || page.HighWater != 5 {
		t.Fatalf("first page = %+v err %v, want 2 events, more, high water 5", page, err)
	}
	page, _ = s.EventsAfter(ctx, alice, 1, 2, 4, 10)
	if len(page.Events) != 2 || page.HasMore || page.Events[1].EventSeq != 4 {
		t.Fatalf("page through 4 = %+v, want events 3 and 4 and no more", page)
	}
	page, _ = s.EventsAfter(ctx, alice, 1, 0, 0, 0)
	if len(page.Events) != 5 {
		t.Fatalf("limit 0 = %d events, want the default page", len(page.Events))
	}
}
