package postgres

import (
	"context"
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
	// message_reactions is not written by REACT any more; seed totals so the check that pruning leaves them
	// alone (below) still means something.
	fx.exec(`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count)
	         SELECT $1, m, 'alice', k.react_key, k.react_id, 1 FROM reacts k, (VALUES (1), (2)) v(m)
	          WHERE k.react_key IN ('like', 'heart') AND k.status = 'published'`, reactConv)
	cut := time.Now().Add(-7 * 24 * time.Hour)

	n, err := f.PruneReactLog(context.Background(), cut, 2)
	if err != nil || n != 2 {
		t.Fatalf("first batch (limit 2) = %d, %v, want 2", n, err)
	}
	n, err = f.PruneReactLog(context.Background(), cut, 5000)
	if err != nil || n != 1 {
		t.Fatalf("second batch = %d, %v, want 1", n, err)
	}
	n, err = f.PruneReactLog(context.Background(), cut, 5000)
	if err != nil || n != 0 {
		t.Fatalf("third batch = %d, %v, want 0", n, err)
	}
	if got := fx.n(`SELECT count(*) FROM react_ops WHERE client_react_id IN ('mid', 'new')`); got != 2 {
		t.Fatalf("kept rows = %d, want mid and new", got)
	}
	if got := fx.n(`SELECT count(*) FROM react_ops`); got != 2 {
		t.Fatalf("react_ops rows = %d, want 2", got)
	}
	// The reactions themselves are not the log: counts and revisions stay.
	if got := fx.n(`SELECT count(*) FROM message_reactions`); got != 4 {
		t.Fatalf("message_reactions rows = %d, want 4 (like and heart on 1 and on 2)", got)
	}
	if n, err := f.PruneReactLog(context.Background(), cut, 0); err != nil || n != 0 {
		t.Fatalf("limit 0 = %d, %v", n, err)
	}
}
