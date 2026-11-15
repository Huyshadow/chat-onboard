package reaction

import (
	"context"
	"sync"
	"testing"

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
}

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

	setup := func(t *testing.T) (*Service, FrameStore, StoreFixture) {
		store, fx := newStore(t)
		for _, u := range []string{"alice", "bob", "carol"} {
			fx.AddMember(conv, u)
		}
		fx.AddMessage(conv, 1)
		fx.AddMessage(conv, 2)
		return NewService(Deps{Store: store}), store, fx
	}
	sel := func(op string, seq int64, react string, base int64) reaction.FrameOp {
		return reaction.FrameOp{Kind: reaction.OpSelect, OpID: op, Conv: conv, Seq: seq, ReactID: react, BaseRevision: base}
	}
	rem := func(op string, seq int64, base int64) reaction.FrameOp {
		return reaction.FrameOp{Kind: reaction.OpRemove, OpID: op, Conv: conv, Seq: seq, BaseRevision: base}
	}
	apply := func(t *testing.T, s *Service, a reaction.Actor, op reaction.FrameOp) reaction.Decision {
		t.Helper()
		d, err := s.Apply(ctx, a, op)
		if err != nil {
			t.Fatalf("Apply(%s %+v): %v", a.User, op, err)
		}
		return d
	}
	expect := func(t *testing.T, got reaction.Decision, code reaction.Code, react string, rev int64) {
		t.Helper()
		gotReact := ""
		if got.Frame != nil {
			gotReact = got.Frame.ReactID
		}
		if got.Code != code || gotReact != react || got.Revision != rev {
			t.Fatalf("decision = %s react %q rev %d, want %s react %q rev %d", got.Code, gotReact, got.Revision, code, react, rev)
		}
	}
	events := func(t *testing.T, store FrameStore, after int64) []reaction.Event {
		t.Helper()
		evs, _, err := store.EventsAfter(ctx, conv, after, 0, 100)
		if err != nil {
			t.Fatal(err)
		}
		return evs
	}

	t.Run("select, replace, remove by the owner; events numbered after the messages", func(t *testing.T) {
		s, store, _ := setup(t)
		d := apply(t, s, alice, sel("o1", 1, ReactLike, 0))
		expect(t, d, reaction.Applied, ReactLike, 1)
		if d.EventSeq != 3 || d.Frame.ReactKey != "like" || d.Frame.Owner != "alice" {
			t.Fatalf("first select = %+v frame %+v, want event 3 after two message_created, key like, owner alice", d, d.Frame)
		}
		expect(t, apply(t, s, alice, sel("o2", 1, ReactHeart, 1)), reaction.Applied, ReactHeart, 2)
		expect(t, apply(t, s, alice, rem("o3", 1, 2)), reaction.Applied, "", 3)
		got := events(t, store, 0)
		if len(got) != 5 {
			t.Fatalf("events = %+v, want 2 message_created + 3 frame events", got)
		}
		want := []reaction.Event{
			{Conv: conv, EventSeq: 3, Kind: reaction.EventFrameSelected, MessageSeq: 1, ActorUser: "alice", ActorDevice: "phone", OpID: "o1", ReactID: ReactLike, Revision: 1},
			{Conv: conv, EventSeq: 4, Kind: reaction.EventFrameSelected, MessageSeq: 1, ActorUser: "alice", ActorDevice: "phone", OpID: "o2", ReactID: ReactHeart, Revision: 2},
			{Conv: conv, EventSeq: 5, Kind: reaction.EventFrameRemoved, MessageSeq: 1, ActorUser: "alice", ActorDevice: "phone", OpID: "o3", Revision: 3},
		}
		for i, w := range want {
			if got[2+i] != w {
				t.Errorf("event %d = %+v, want %+v", 3+i, got[2+i], w)
			}
		}
		if got[0].Kind != reaction.EventMessageCreated || got[0].EventSeq != 1 || got[1].MessageSeq != 2 {
			t.Errorf("message events = %+v %+v", got[0], got[1])
		}
	})

	t.Run("owner rule: another member is refused with the owner's frame, nothing written", func(t *testing.T) {
		s, store, _ := setup(t)
		apply(t, s, alice, sel("o1", 1, ReactLike, 0))
		d := apply(t, s, bob, sel("b1", 1, ReactHeart, 1))
		expect(t, d, reaction.Forbidden, ReactLike, 1)
		expect(t, apply(t, s, bob, rem("b2", 1, 0)), reaction.Forbidden, ReactLike, 1)
		if n := len(events(t, store, 0)); n != 3 {
			t.Fatalf("%d events after two refusals, want 3", n)
		}
	})

	t.Run("an empty frame is open to anyone again after the owner removes it", func(t *testing.T) {
		s, _, _ := setup(t)
		apply(t, s, alice, sel("o1", 1, ReactLike, 0))
		apply(t, s, alice, rem("o2", 1, 1))
		expect(t, apply(t, s, bob, sel("b1", 1, ReactHeart, 1)), reaction.Conflict, "", 2)
		d := apply(t, s, bob, sel("b2", 1, ReactHeart, 2))
		expect(t, d, reaction.Applied, ReactHeart, 3)
		if d.Frame.Owner != "bob" {
			t.Fatalf("owner = %q, want bob", d.Frame.Owner)
		}
	})

	t.Run("an owner who left no longer holds the frame", func(t *testing.T) {
		s, _, fx := setup(t)
		apply(t, s, alice, sel("o1", 1, ReactLike, 0))
		fx.RemoveMember(conv, "alice")
		expect(t, apply(t, s, bob, sel("b1", 1, ReactHeart, 1)), reaction.Applied, ReactHeart, 2)
		expect(t, apply(t, s, alice, rem("o2", 1, 2)), reaction.Forbidden, "", 0)
	})

	t.Run("no-op still takes an event_seq and keeps the revision", func(t *testing.T) {
		s, store, _ := setup(t)
		apply(t, s, alice, sel("o1", 1, ReactLike, 0))
		d := apply(t, s, alice, sel("o2", 1, ReactLike, 1))
		expect(t, d, reaction.Noop, ReactLike, 1)
		got := events(t, store, 3)
		if len(got) != 1 || !got[0].Noop || got[0].EventSeq != 4 || got[0].Revision != 1 || got[0].ReactID != ReactLike {
			t.Fatalf("no-op event = %+v", got)
		}
		expect(t, apply(t, s, bob, rem("b1", 2, 0)), reaction.Noop, "", 0)
	})

	t.Run("a resent op gets its first answer even after the frame moved on; other content is ID_REUSE", func(t *testing.T) {
		s, store, _ := setup(t)
		first := apply(t, s, alice, sel("o1", 1, ReactLike, 0))
		apply(t, s, alice, rem("o2", 1, 1))
		apply(t, s, bob, sel("b1", 1, ReactHeart, 2))
		again := apply(t, s, alice, sel("o1", 1, ReactLike, 0))
		if again.Code != reaction.Applied || again.EventSeq != first.EventSeq || again.Revision != 1 ||
			again.Frame == nil || again.Frame.ReactID != ReactLike {
			t.Fatalf("replay = %+v frame %+v, want the first answer %+v", again, again.Frame, first)
		}
		expect(t, apply(t, s, alice, sel("o1", 1, ReactHeart, 0)), reaction.IDReuse, "", 0)
		expect(t, apply(t, s, alice, rem("o1", 1, 0)), reaction.IDReuse, "", 0)
		// The same op id from another device is another op.
		expect(t, apply(t, s, alice2, sel("o1", 2, ReactLike, 0)), reaction.Applied, ReactLike, 1)
		if n := len(events(t, store, 0)); n != 6 {
			t.Fatalf("%d events, want 6 (replays write nothing)", n)
		}
	})

	t.Run("a resent no-op gets its no-op answer", func(t *testing.T) {
		s, _, _ := setup(t)
		first := apply(t, s, alice, rem("o1", 1, 0))
		again := apply(t, s, alice, rem("o1", 1, 0))
		if again.Code != reaction.Noop || again.EventSeq != first.EventSeq || again.Frame != nil {
			t.Fatalf("replayed no-op = %+v, want %+v", again, first)
		}
	})

	t.Run("unknown message, recalled message, unknown react, non-member", func(t *testing.T) {
		s, _, fx := setup(t)
		apply(t, s, alice, sel("o1", 2, ReactLike, 0))
		fx.Recall(conv, 2)
		expect(t, apply(t, s, alice, sel("o2", 9, ReactLike, 0)), reaction.UnknownMessage, "", 0)
		expect(t, apply(t, s, alice, sel("o3", 2, ReactHeart, 1)), reaction.UnknownMessage, "", 0)
		expect(t, apply(t, s, alice, sel("o4", 1, ReactUnknown, 0)), reaction.UnknownFrame, "", 0)
		expect(t, apply(t, s, reaction.Actor{User: "mallory", Device: "x"}, sel("m1", 1, ReactLike, 0)), reaction.Forbidden, "", 0)
	})

	t.Run("two members at once on one message: one applies, the other is refused", func(t *testing.T) {
		for round := 0; round < 20; round++ {
			s, _, _ := setup(t)
			var wg sync.WaitGroup
			got := make([]reaction.Decision, 2)
			for i, a := range []reaction.Actor{alice, bob} {
				wg.Add(1)
				go func() {
					defer wg.Done()
					d, err := s.Apply(ctx, a, sel("c1", 1, ReactLike, 0))
					if err != nil {
						t.Error(err)
					}
					got[i] = d
				}()
			}
			wg.Wait()
			applied, refused := 0, 0
			for _, d := range got {
				switch d.Code {
				case reaction.Applied:
					applied++
				case reaction.Forbidden:
					refused++
				}
			}
			if applied != 1 || refused != 1 {
				t.Fatalf("round %d: %s and %s, want one APPLIED and one FORBIDDEN", round, got[0].Code, got[1].Code)
			}
		}
	})

	t.Run("two devices of one user at once: one applies, the other conflicts", func(t *testing.T) {
		s, _, _ := setup(t)
		var wg sync.WaitGroup
		got := make([]reaction.Code, 2)
		for i, a := range []reaction.Actor{alice, alice2} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				d, err := s.Apply(ctx, a, sel("c1", 1, []string{ReactLike, ReactHeart}[i], 0))
				if err != nil {
					t.Error(err)
				}
				got[i] = d.Code
			}()
		}
		wg.Wait()
		if !(got[0] == reaction.Applied && got[1] == reaction.Conflict) && !(got[0] == reaction.Conflict && got[1] == reaction.Applied) {
			t.Fatalf("outcomes %v, want one APPLIED and one CONFLICT", got)
		}
	})

	t.Run("EventsAfter pages through a fixed high-water mark", func(t *testing.T) {
		s, store, _ := setup(t)
		apply(t, s, alice, sel("o1", 1, ReactLike, 0))
		apply(t, s, alice, sel("o2", 2, ReactHeart, 0))
		page, high, err := store.EventsAfter(ctx, conv, 1, 3, 10)
		if err != nil || high != 4 || len(page) != 2 || page[0].EventSeq != 2 || page[1].EventSeq != 3 {
			t.Fatalf("EventsAfter(1, through 3) = %+v high %d err %v", page, high, err)
		}
		page, _, _ = store.EventsAfter(ctx, conv, 0, 0, 2)
		if len(page) != 2 || page[1].EventSeq != 2 {
			t.Fatalf("limit 2 = %+v", page)
		}
		page, high, _ = store.EventsAfter(ctx, 99, 0, 0, 10)
		if len(page) != 0 || high != 0 {
			t.Fatalf("empty conversation = %+v high %d", page, high)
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
