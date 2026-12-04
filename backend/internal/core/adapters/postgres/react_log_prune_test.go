package postgres

import (
	"context"
	"slices"
	"testing"
	"time"
)

// TestPruneReactLogDeletesOlderThan7d: rows at now-8d go, rows at now-6d and now stay; the retention is
// the caller's cut-off and limit bounds one batch.
func TestPruneReactLogDeletesOlderThan7d(t *testing.T) {
	f, fx := reactSetup(t)
	apply(t, f, reactAlice, tap("old1", 1, "like"), tap("old2", 1, "heart"), tap("old3", 2, "like"),
		tap("mid", 2, "heart"), tap("new", 1, "like"))
	fx.exec(`UPDATE react_ops SET created_at = now() - interval '8 days' WHERE client_react_id LIKE 'old%'`)
	fx.exec(`UPDATE react_ops SET created_at = now() - interval '6 days' WHERE client_react_id = 'mid'`)
	cut := time.Now().Add(-7 * 24 * time.Hour)

	p, err := f.PruneReactLog(context.Background(), cut, 2)
	if n := p.Rows; err != nil || n != 2 {
		t.Fatalf("first batch (limit 2) = %+v, %v, want 2 rows", p, err)
	}
	p, err = f.PruneReactLog(context.Background(), cut, 5000)
	if n := p.Rows; err != nil || n != 1 {
		t.Fatalf("second batch = %+v, %v, want 1 row", p, err)
	}
	p, err = f.PruneReactLog(context.Background(), cut, 5000)
	if n := p.Rows; err != nil || n != 0 {
		t.Fatalf("third batch = %+v, %v, want 0 rows", p, err)
	}
	if got := fx.n(`SELECT count(*) FROM react_ops WHERE client_react_id IN ('mid', 'new')`); got != 2 {
		t.Fatalf("kept rows = %d, want mid and new", got)
	}
	if got := fx.n(`SELECT count(*) FROM react_ops`); got != 2 {
		t.Fatalf("react_ops rows = %d, want 2", got)
	}
	if p, err := f.PruneReactLog(context.Background(), cut, 0); err != nil || p.Rows != 0 || len(p.Convs) != 0 {
		t.Fatalf("limit 0 = %+v, %v", p, err)
	}
}

// TestPruneReactLogMovesTheWatermark: each prune batch records, in the same statement as the delete, the
// newest id it removed on the chat's conversations row (react_pruned_seq); it only goes up, and another
// chat's watermark is its own. This is what tells a log reader that rows are gone.
func TestPruneReactLogMovesTheWatermark(t *testing.T) {
	f, fx := reactSetup(t)
	fx.AddMember(92, "bob")
	apply(t, f, reactAlice, tap("w1", 1, "like"), tap("w2", 1, "heart"), tap("w3", 2, "like"), tap("w4", 2, "heart"))
	ids := []int64{fx.seqOfRow("w1"), fx.seqOfRow("w2"), fx.seqOfRow("w3"), fx.seqOfRow("w4")}
	fx.exec(`INSERT INTO react_ops (user_id, device_id, client_react_id, conv_id, server_id, react_key, op, status, count)
	         VALUES ('alice', 'phone', 'other-chat', 92, 1, 'like', 'add', 'ok', 1)`)
	fx.exec(`UPDATE react_ops SET created_at = now() - interval '8 days'`)
	watermark := func(conv int64) int64 {
		return int64(fx.n(`SELECT react_pruned_seq FROM conversations WHERE conv_id = $1`, conv))
	}
	if watermark(reactConv) != 0 || watermark(92) != 0 {
		t.Fatal("a chat that was never pruned must have watermark 0")
	}
	cut := time.Now().Add(-7 * 24 * time.Hour)
	if p, err := f.PruneReactLog(context.Background(), cut, 1); err != nil || p.Rows != 1 || len(p.Convs) != 1 {
		t.Fatalf("batch of 1 = %+v, %v, want 1 row of 1 chat", p, err)
	}
	first := watermark(reactConv) + watermark(92) // exactly one chat has moved
	if first == 0 {
		t.Fatal("the first batch did not move a watermark")
	}
	rest, err := f.PruneReactLog(context.Background(), cut, 5000)
	if err != nil || rest.Rows != 4 {
		t.Fatalf("rest = %+v, %v, want 4 rows", rest, err)
	}
	// What react_log.retention logs: the chats whose watermark this batch set, and the highest one.
	if !slices.Equal(rest.Convs, []int64{reactConv, 92}) && !slices.Equal(rest.Convs, []int64{92, reactConv}) {
		t.Fatalf("convs = %v, want %d and 92", rest.Convs, reactConv)
	}
	if want := max(watermark(reactConv), watermark(92)); rest.MaxSeq != want {
		t.Fatalf("max seq = %d, want the highest watermark set, %d", rest.MaxSeq, want)
	}
	if got := watermark(reactConv); got != ids[3] {
		t.Fatalf("watermark of the chat = %d, want its newest pruned id %d", got, ids[3])
	}
	if got := watermark(92); got == 0 || got == ids[3] {
		t.Fatalf("watermark of the other chat = %d, want its own", got)
	}
	before := watermark(reactConv)
	if p, err := f.PruneReactLog(context.Background(), cut, 5000); err != nil || p.Rows != 0 || len(p.Convs) != 0 || p.MaxSeq != 0 || watermark(reactConv) != before {
		t.Fatalf("a prune that deleted nothing = %+v, %v, watermark %d -> %d, want it unchanged", p, err, before, watermark(reactConv))
	}
}
