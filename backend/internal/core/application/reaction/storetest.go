package reaction

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/domain/reaction"
)

// The two published reacts every FrameStore under test knows (the seeded catalogue's 'like' and
// 'heart'), and one id it must not.
const (
	ReactLike    = "00000000-0000-7000-8000-000000000001"
	ReactHeart   = "00000000-0000-7000-8000-000000000002"
	ReactUnknown = "00000000-0000-7000-8000-0000000000ff"
)

// StoreFixture sets up what a FrameStore reads but does not own.
type StoreFixture interface {
	AddMember(conv int64, user string)
	RemoveMember(conv int64, user string)
	// AddMessage creates message seq of conv (sent by the conversation's first member), with its
	// message_created event.
	AddMessage(conv, seq int64)
	Recall(conv, seq int64)
	// Counts reads a message's stored counts as countLine strings, sorted, and its revision.
	Counts(ctx context.Context, conv, seq int64) ([]string, int64, error)
	// Delivered finishes fan-out of every event of conv: their outbox rows go.
	Delivered(conv int64)
}

// countLine is how the contract compares stored counts: "user key=count".
func countLine(user, key string, n int64) string { return fmt.Sprintf("%s %s=%d", user, key, n) }

// RunStoreContract runs the FrameStore behaviour every implementation must share: the in-memory
// store in this package's tests, Postgres in core/adapters/postgres. newStore returns an empty
// store whose catalogue publishes ReactLike ('like') and ReactHeart ('heart').
func RunStoreContract(t *testing.T, newStore func(t *testing.T) (FrameStore, StoreFixture)) {
	ctx := context.Background()
	alice := reaction.Actor{User: "alice", Device: "phone"}
	bob := reaction.Actor{User: "bob", Device: "laptop"}
	alice2 := reaction.Actor{User: "alice", Device: "tablet"}
	// Its own conversation: a shared test database keeps members between tests, and the seeded
	// conversations belong to other suites.
	const conv = 91

	carolOf := func() reaction.Actor { return reaction.Actor{User: "carol", Device: "pc"} }

	setup := func(t *testing.T) (*Service, FrameStore, StoreFixture) {
		store, fx := newStore(t)
		for _, u := range []string{"alice", "bob", "carol"} {
			fx.AddMember(conv, u)
		}
		fx.AddMessage(conv, 1)
		fx.AddMessage(conv, 2)
		return NewService(Deps{Store: store}), store, fx
	}
	add := func(op string, seq int64, react string, delta int64) reaction.ReactOp {
		return reaction.ReactOp{Kind: reaction.OpAdd, OpID: op, Conv: conv, Seq: seq, ReactID: react, Delta: delta}
	}
	clear := func(op string, seq int64) reaction.ReactOp {
		return reaction.ReactOp{Kind: reaction.OpClear, OpID: op, Conv: conv, Seq: seq}
	}
	apply := func(t *testing.T, s *Service, a reaction.Actor, op reaction.ReactOp) reaction.Decision {
		t.Helper()
		d, err := s.Apply(ctx, a, op)
		if err != nil {
			t.Fatalf("Apply(%s %+v): %v", a.User, op, err)
		}
		return d
	}
	expect := func(t *testing.T, got reaction.Decision, code reaction.Code, count, rev int64) {
		t.Helper()
		if got.Code != code || got.Count != count || got.Revision != rev {
			t.Fatalf("decision = %s count %d rev %d, want %s count %d rev %d", got.Code, got.Count, got.Revision, code, count, rev)
		}
	}
	counts := func(t *testing.T, fx StoreFixture, seq int64, want ...string) {
		t.Helper()
		got, _, err := fx.Counts(ctx, conv, seq)
		if err != nil {
			t.Fatal(err)
		}
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatalf("counts on %d = %v, want %v", seq, got, want)
		}
	}
	events := func(t *testing.T, store FrameStore, after int64) []reaction.Event {
		t.Helper()
		evs, _, _, err := store.EventsAfter(ctx, conv, after, 0, 100)
		if err != nil {
			t.Fatal(err)
		}
		return evs
	}

	t.Run("each tap adds per member and per react; events carry the absolute count", func(t *testing.T) {
		s, store, fx := setup(t)
		d := apply(t, s, alice, add("o1", 1, ReactHeart, 2))
		expect(t, d, reaction.Applied, 2, 1)
		if d.EventSeq != 3 || d.ReactKey != "heart" {
			t.Fatalf("first add = %+v, want event 3 after two message_created, key heart", d)
		}
		expect(t, apply(t, s, alice, add("o2", 1, ReactLike, 1)), reaction.Applied, 1, 2)
		expect(t, apply(t, s, bob, add("b1", 1, ReactHeart, 1)), reaction.Applied, 1, 3)
		expect(t, apply(t, s, alice, add("o3", 1, ReactHeart, 5)), reaction.Applied, 7, 4)
		counts(t, fx, 1, "alice heart=7", "alice like=1", "bob heart=1")
		got := events(t, store, 0)
		if len(got) != 6 {
			t.Fatalf("events = %+v, want 2 message_created + 4 react events", got)
		}
		want := reaction.Event{Conv: conv, EventSeq: 6, Kind: reaction.EventReactionAdded, MessageSeq: 1, ActorUser: "alice",
			ActorDevice: "phone", OpID: "o3", ReactID: ReactHeart, ReactKey: "heart", Count: 7, Delta: 5, Revision: 4}
		if got[5] != want {
			t.Errorf("event 6 = %+v, want %+v", got[5], want)
		}
		if got[0].Kind != reaction.EventMessageCreated || got[0].EventSeq != 1 || got[1].MessageSeq != 2 {
			t.Errorf("message events = %+v %+v", got[0], got[1])
		}
	})

	t.Run("every tap counts: there is no cap", func(t *testing.T) {
		s, _, fx := setup(t)
		apply(t, s, alice, add("o1", 1, ReactHeart, 7))
		expect(t, apply(t, s, alice, add("o2", 1, ReactHeart, reaction.MaxDelta)), reaction.Applied, 7+reaction.MaxDelta, 2)
		expect(t, apply(t, s, alice, add("o3", 1, ReactHeart, reaction.MaxDelta)), reaction.Applied, 7+2*reaction.MaxDelta, 3)
		counts(t, fx, 1, fmt.Sprintf("alice heart=%d", 7+2*reaction.MaxDelta))
	})

	t.Run("a clear removes all of the actor's reacts and nobody else's; nothing to clear is a no-op", func(t *testing.T) {
		s, store, fx := setup(t)
		apply(t, s, alice, add("o1", 1, ReactHeart, 2))
		apply(t, s, alice, add("o2", 1, ReactLike, 1))
		apply(t, s, bob, add("b1", 1, ReactHeart, 1))
		expect(t, apply(t, s, alice, clear("o3", 1)), reaction.Applied, 0, 4)
		counts(t, fx, 1, "bob heart=1")
		ev := events(t, store, 5)
		if len(ev) != 1 || ev[0].Kind != reaction.EventReactionsCleared || ev[0].ReactID != "" || ev[0].Revision != 4 || ev[0].Noop {
			t.Fatalf("clear event = %+v", ev)
		}
		expect(t, apply(t, s, alice, clear("o4", 1)), reaction.Noop, 0, 4)
		expect(t, apply(t, s, carolOf(), clear("c1", 2)), reaction.Noop, 0, 0)
		// A new tap after the clear starts from zero.
		expect(t, apply(t, s, alice, add("o5", 1, ReactHeart, 1)), reaction.Applied, 1, 5)
	})

	t.Run("a resent op gets its first answer even after the counts moved on; other content is ID_REUSE", func(t *testing.T) {
		s, store, _ := setup(t)
		first := apply(t, s, alice, add("o1", 1, ReactHeart, 2))
		apply(t, s, alice, add("o2", 1, ReactHeart, 3))
		apply(t, s, bob, add("b1", 1, ReactHeart, 1))
		again := apply(t, s, alice, add("o1", 1, ReactHeart, 2))
		if again.Code != reaction.Applied || again.EventSeq != first.EventSeq || again.Revision != 1 || again.Count != 2 || again.ReactKey != "heart" {
			t.Fatalf("replay = %+v, want the first answer %+v", again, first)
		}
		expect(t, apply(t, s, alice, add("o1", 1, ReactHeart, 3)), reaction.IDReuse, 0, 0)
		expect(t, apply(t, s, alice, add("o1", 1, ReactLike, 2)), reaction.IDReuse, 0, 0)
		expect(t, apply(t, s, alice, clear("o1", 1)), reaction.IDReuse, 0, 0)
		// The same op id from another device is another op.
		expect(t, apply(t, s, alice2, add("o1", 2, ReactHeart, 1)), reaction.Applied, 1, 1)
		if n := len(events(t, store, 0)); n != 6 {
			t.Fatalf("%d events, want 6 (replays write nothing)", n)
		}
	})

	t.Run("a resent no-op clear gets its no-op answer", func(t *testing.T) {
		s, _, _ := setup(t)
		first := apply(t, s, alice, clear("o1", 1))
		again := apply(t, s, alice, clear("o1", 1))
		if again.Code != reaction.Noop || again.EventSeq != first.EventSeq || !again.Replay {
			t.Fatalf("replayed no-op = %+v, want %+v", again, first)
		}
	})

	t.Run("unknown message, recalled message, unknown react, non-member", func(t *testing.T) {
		s, _, fx := setup(t)
		apply(t, s, alice, add("o1", 2, ReactLike, 1))
		fx.Recall(conv, 2)
		counts(t, fx, 2)
		expect(t, apply(t, s, alice, add("o2", 9, ReactLike, 1)), reaction.UnknownMessage, 0, 0)
		expect(t, apply(t, s, alice, add("o3", 2, ReactHeart, 1)), reaction.UnknownMessage, 0, 0)
		expect(t, apply(t, s, alice, clear("o5", 2)), reaction.UnknownMessage, 0, 0)
		expect(t, apply(t, s, alice, add("o4", 1, ReactUnknown, 1)), reaction.UnknownFrame, 0, 0)
		expect(t, apply(t, s, reaction.Actor{User: "mallory", Device: "x"}, add("m1", 1, ReactLike, 1)), reaction.Forbidden, 0, 0)
		fx.RemoveMember(conv, "bob")
		expect(t, apply(t, s, bob, add("b1", 1, ReactLike, 1)), reaction.Forbidden, 0, 0)
	})

	t.Run("members and devices tapping at once: every accepted tap is counted once", func(t *testing.T) {
		for round := 0; round < 10; round++ {
			s, _, fx := setup(t)
			var wg sync.WaitGroup
			for i, a := range []reaction.Actor{alice, alice2, bob} {
				for j := range 3 {
					wg.Add(1)
					go func() {
						defer wg.Done()
						d, err := s.Apply(ctx, a, add(fmt.Sprintf("r%d-%d-%d", round, i, j), 1, ReactHeart, 1))
						if err != nil || d.Code != reaction.Applied {
							t.Errorf("%s: %+v %v", a.User, d, err)
						}
					}()
				}
			}
			wg.Wait()
			counts(t, fx, 1, "alice heart=6", "bob heart=3")
			if _, rev, _ := fx.Counts(ctx, conv, 1); rev != 9 {
				t.Fatalf("round %d: revision %d, want 9 (one per accepted add)", round, rev)
			}
		}
	})

	t.Run("EventsAfter pages through a fixed high-water mark", func(t *testing.T) {
		s, store, _ := setup(t)
		apply(t, s, alice, add("o1", 1, ReactLike, 1))
		apply(t, s, alice, add("o2", 2, ReactHeart, 1))
		page, high, pruned, err := store.EventsAfter(ctx, conv, 1, 3, 10)
		if err != nil || high != 4 || pruned != 0 || len(page) != 2 || page[0].EventSeq != 2 || page[1].EventSeq != 3 {
			t.Fatalf("EventsAfter(1, through 3) = %+v high %d pruned %d err %v", page, high, pruned, err)
		}
		page, _, _, _ = store.EventsAfter(ctx, conv, 0, 0, 2)
		if len(page) != 2 || page[1].EventSeq != 2 {
			t.Fatalf("limit 2 = %+v", page)
		}
		page, high, pruned, _ = store.EventsAfter(ctx, 99, 0, 0, 10)
		if len(page) != 0 || high != 0 || pruned != 0 {
			t.Fatalf("empty conversation = %+v high %d pruned %d", page, high, pruned)
		}
	})

	// RC-30. Every event here is younger than an hour, so "before now + 1 h" makes all of them old.
	later := func() time.Time { return time.Now().Add(time.Hour) }

	t.Run("prune keeps young events and events still in the outbox", func(t *testing.T) {
		s, store, _ := setup(t)
		apply(t, s, alice, add("o1", 1, ReactLike, 1))
		if n, err := store.PruneEvents(ctx, time.Now().Add(-time.Hour), 100); err != nil || n != 0 {
			t.Fatalf("young events: pruned %d, err %v, want none", n, err)
		}
		if n, err := store.PruneEvents(ctx, later(), 100); err != nil || n != 0 {
			t.Fatalf("events still in the outbox: pruned %d, err %v, want none", n, err)
		}
	})

	t.Run("prune deletes the old prefix, keeps the newest, and EVENT_SYNC starts past the pruned mark", func(t *testing.T) {
		s, store, fx := setup(t)
		apply(t, s, alice, add("o1", 1, ReactLike, 1))
		apply(t, s, bob, add("b1", 2, ReactHeart, 2))
		fx.Delivered(conv)
		// Events 1 and 2 are the message_created ones, 3 and 4 the adds: everything but 4 goes.
		if n, err := store.PruneEvents(ctx, later(), 100); err != nil || n != 3 {
			t.Fatalf("pruned %d, err %v, want 3", n, err)
		}
		page, high, pruned, err := store.EventsAfter(ctx, conv, 0, 0, 10)
		if err != nil || high != 4 || pruned != 3 || len(page) != 1 || page[0].EventSeq != 4 {
			t.Fatalf("after prune: %+v high %d pruned %d err %v, want event 4 alone, pruned through 3", page, high, pruned, err)
		}
		p, err := s.EventsAfter(ctx, alice, conv, 1, 0, 10)
		if err != nil || p.PrunedThrough != 3 || len(p.Events) != 1 {
			t.Fatalf("service page from 1 = %+v, err %v, want PrunedThrough 3", p, err)
		}
		if p, _ := s.EventsAfter(ctx, alice, conv, 3, 0, 10); p.PrunedThrough != 0 {
			t.Fatalf("a cursor at the pruned mark is not behind it: %+v", p)
		}
		// Counts never live in the log: pruning changes none, and the next event follows on.
		counts(t, fx, 1, "alice like=1")
		if d := apply(t, s, alice, add("o2", 1, ReactLike, 1)); d.EventSeq != 5 || d.Count != 2 {
			t.Fatalf("next add after prune = %+v, want event 5 and count 2", d)
		}
	})

	t.Run("prune stops at batch", func(t *testing.T) {
		s, store, fx := setup(t)
		apply(t, s, alice, add("o1", 1, ReactLike, 1))
		fx.Delivered(conv)
		if n, _ := store.PruneEvents(ctx, later(), 2); n != 2 {
			t.Fatalf("batch 2 pruned %d", n)
		}
		if _, _, pruned, _ := store.EventsAfter(ctx, conv, 0, 0, 10); pruned != 2 {
			t.Fatalf("pruned mark %d after one batch of 2, want 2", pruned)
		}
	})

	t.Run("Reacts lists the published catalogue, ordered by id", func(t *testing.T) {
		_, store, _ := setup(t)
		list, err := store.Reacts(ctx)
		if err != nil {
			t.Fatalf("Reacts: %v", err)
		}
		keys := map[string]string{}
		for i, r := range list {
			if i > 0 && list[i-1].ID >= r.ID {
				t.Fatalf("not ordered by id: %+v", list)
			}
			if r.Renderer == "" || r.StaticPath == "" || len(r.SHA256) != 64 {
				t.Fatalf("incomplete react %+v", r)
			}
			keys[r.ID] = r.Key
		}
		if keys[ReactLike] != "like" || keys[ReactHeart] != "heart" {
			t.Fatalf("catalogue %+v lacks like and heart", list)
		}
		if _, ok := keys[ReactUnknown]; ok {
			t.Fatalf("catalogue lists %s", ReactUnknown)
		}
	})
}
