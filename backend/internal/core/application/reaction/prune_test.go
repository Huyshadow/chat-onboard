package reaction

import (
	"context"
	"testing"
	"time"

	"github.com/huydang/backend/internal/domain/reaction"
)

func TestNewPrunerRefusesUnderSevenDays(t *testing.T) {
	if _, err := NewPruner(NewMemoryStore(nil), MinRetention-time.Second, time.Now); err == nil {
		t.Fatal("a retention under 7 days was accepted: op_id dedupe would end before client retries do")
	}
	if _, err := NewPruner(NewMemoryStore(nil), MinRetention, time.Now); err != nil {
		t.Fatalf("7 days refused: %v", err)
	}
}

// TestPruneOnceDeletesOnlyPastTheWindow: on day 9 with a 7-day window, events from days 0 and 1 go;
// an event exactly at the cutoff (day 2) would stay. The newest event of a conversation stays
// whatever its age, so the high-water mark survives.
func TestPruneOnceDeletesOnlyPastTheWindow(t *testing.T) {
	ctx := context.Background()
	start := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	clock := start
	m := NewMemoryStore(map[string]string{ReactLike: "like"})
	m.Now = func() time.Time { return clock }
	m.AddMember(1, "alice")
	m.AddMessage(1, 1) // event 1, day 0
	s := NewService(Deps{Store: m})
	clock = start.Add(24 * time.Hour)
	s.Apply(ctx, alice, reaction.ReactOp{Kind: reaction.OpAdd, OpID: "o1", Conv: 1, Seq: 1, ReactID: ReactLike, Delta: 1}) // event 2, day 1
	clock = start.Add(9 * 24 * time.Hour)
	s.Apply(ctx, alice, reaction.ReactOp{Kind: reaction.OpAdd, OpID: "o2", Conv: 1, Seq: 1, ReactID: ReactLike, Delta: 1}) // event 3, day 9
	m.Delivered(1)

	p, _ := NewPruner(m, MinRetention, func() time.Time { return clock })
	if n, err := p.PruneOnce(ctx); err != nil || n != 2 {
		t.Fatalf("day 9, 7-day window: pruned %d (err %v), want events 1 and 2", n, err)
	}
	page, err := s.EventsAfter(ctx, alice, 1, 0, 0, 10)
	if err != nil || page.PrunedThrough != 2 || page.HighWater != 3 || len(page.Events) != 1 {
		t.Fatalf("page after prune = %+v, err %v", page, err)
	}
	clock = start.Add(30 * 24 * time.Hour)
	if n, _ := p.PruneOnce(ctx); n != 0 {
		t.Fatalf("pruned the newest event (%d): the high-water mark would be lost", n)
	}
}
