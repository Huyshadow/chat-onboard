package postgres

import (
	"context"
	"fmt"
	"github.com/huydang/backend/internal/platform/observability"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/platform/observability/metrics"
)

// The cost of one message's transaction (server-side enhancement notes, 4 Dec): ApplyMessage reads every
// op's earlier answer in one query and sends all its rows in one batch, so its round trips do not grow
// with the ops; heldCounts says how many add rows it read; the oldest open transaction is a gauge, because
// it is what holds a log read back.

// TestApplyMessageSameIDTwice: an id seen twice in one message's ops is decided against the row the first
// one wrote in the same transaction: the same op replays its seq, a different op is id_reused. One row.
func TestApplyMessageSameIDTwice(t *testing.T) {
	f, fx := reactSetup(t)
	out, err := f.ApplyMessage(context.Background(), reactAlice, reactConv, 1,
		[]reaction.Item{tap("a", 1, "like"), tap("a", 1, "like"), tap("a", 1, "heart")})
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Ops) != 3 {
		t.Fatalf("ops = %+v, want 3", out.Ops)
	}
	first := fx.seqOfRow("a")
	if out.Ops[0].Status != reaction.StatusOK || out.Ops[0].Seq != first {
		t.Errorf("first = %+v, want ok at seq %d", out.Ops[0], first)
	}
	if out.Ops[1].Status != reaction.StatusOK || out.Ops[1].Seq != first {
		t.Errorf("same op again = %+v, want its replay at seq %d", out.Ops[1], first)
	}
	if out.Ops[2].Status != reaction.StatusRejected || out.Ops[2].Code != reaction.CodeIDReused {
		t.Errorf("same id, other emoji = %+v, want rejected id_reused", out.Ops[2])
	}
	if got := fx.n(`SELECT count(*) FROM react_ops WHERE user_id = 'alice'`); got != 1 {
		t.Fatalf("react_ops rows = %d, want 1", got)
	}
}

// TestApplyMessageSameIDClearAllTwice: a clear of everything written in this transaction (one row per emoji,
// the last under the op's id) replays as itself when the same op follows it.
func TestApplyMessageSameIDClearAllTwice(t *testing.T) {
	f, fx := reactSetup(t)
	apply(t, f, reactAlice, tap("a", 1, "like"), tap("b", 1, "heart"))
	out, err := f.ApplyMessage(context.Background(), reactAlice, reactConv, 1, []reaction.Item{clearTaps("c", 1), clearTaps("c", 1)})
	if err != nil {
		t.Fatal(err)
	}
	// The second is answered from the first: same seq and status, its outcome is a replay.
	replay := out.Ops[0]
	replay.Outcome = reaction.OutcomeReplayed
	if out.Ops[0].Seq != fx.seqOfRow("c") || out.Ops[0].Outcome != reaction.OutcomeApplied || out.Ops[1] != replay {
		t.Fatalf("ops = %+v, want the clear and its replay at seq %d", out.Ops, fx.seqOfRow("c"))
	}
	if got := fx.n(`SELECT count(*) FROM react_ops WHERE op = 'clear'`); got != 2 { // one row per emoji held
		t.Fatalf("clear rows = %d, want 2", got)
	}
}

// TestHeldCountsMeasured: every apply adds the add rows heldCounts read to react_held_rows (and one to
// react_held_reads). The rows read are all the actor's adds on the message, also those before a clear:
// that is the cost that grows with taps.
func TestHeldCountsMeasured(t *testing.T) {
	f, _ := reactSetup(t)
	apply(t, f, reactAlice, tap("a", 1, "like"), tap("b", 1, "like"), tap("c", 1, "like"), clearKey("d", 1, "like"))
	apply(t, f, reactBob, tap("e", 1, "like")) // another user's rows are not read
	reads, rows := metrics.ReactHeldReads.Value(), metrics.ReactHeldRows.Value()
	apply(t, f, reactAlice, tap("f", 1, "like"))
	if got := metrics.ReactHeldReads.Value() - reads; got != 1 {
		t.Errorf("react_held_reads moved by %d, want 1", got)
	}
	if got := metrics.ReactHeldRows.Value() - rows; got != 3 {
		t.Errorf("react_held_rows moved by %d, want 3 (alice's three adds, the one before her clear included)", got)
	}
}

// TestHeldScanLogged: a read of at least heldScanLogRows add rows logs react.held_scan with the message and
// the count, so a hot message can be found in Loki.
func TestHeldScanLogged(t *testing.T) {
	f, _ := reactSetup(t)
	defer func(n int64) { heldScanLogRows = n }(heldScanLogRows)
	heldScanLogRows = 2
	apply(t, f, reactAlice, tap("a", 1, "like"), tap("b", 1, "like"))
	logs := captureLog(t)
	apply(t, f, reactAlice, tap("c", 1, "like"))
	if !strings.Contains(logs.String(), "react.held_scan") || !strings.Contains(logs.String(), "rows=2") {
		t.Fatalf("no react.held_scan with rows=2:\n%s", logs.String())
	}
}

// TestReactLogLinesHashUser: react.logged and react.clear_mismatch carry user_hash (the first 12 hex of
// sha256, as the client observer), never the user id.
func TestReactLogLinesHashUser(t *testing.T) {
	f, _ := reactSetup(t)
	logs := captureLog(t)
	apply(t, f, reactAlice, tap("a", 1, "like"), reaction.Item{ClientReactID: "b", ServerID: 1, ReactKey: "like", Op: reaction.OpClear, Amount: 5})
	out := logs.String()
	if strings.Contains(out, "user=alice") {
		t.Fatalf("a react line carries the user id:\n%s", out)
	}
	want := "user_hash=" + observability.UserHash("alice")
	if strings.Count(out, want) != 3 { // two react.logged, one react.clear_mismatch
		t.Fatalf("lines with %s = %d, want 3:\n%s", want, strings.Count(out, want), out)
	}
	if len(observability.UserHash("alice")) != 12 || observability.UserHash("alice") == observability.UserHash("bob") {
		t.Fatalf("observability.UserHash(alice) = %q", observability.UserHash("alice"))
	}
}

// TestOldestXactMs: a transaction that holds an xid open is the age the gauge reports.
func TestOldestXactMs(t *testing.T) {
	_, fx := reactSetup(t)
	ctx := context.Background()
	tx, err := fx.p.pgx.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SELECT pg_current_xact_id()`); err != nil {
		t.Fatal(err)
	}
	time.Sleep(150 * time.Millisecond)
	ms, err := fx.p.OldestXactMs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if ms < 150 {
		t.Fatalf("oldest xact = %d ms, want >= 150", ms)
	}
	tx.Rollback(ctx)
	if ms, err = fx.p.OldestXactMs(ctx); err != nil || ms >= 150 {
		t.Fatalf("after rollback: %d ms, %v; want below 150", ms, err)
	}
}

// BenchmarkApplyMessage: one message's transaction for n ops (all adds of one user, different emojis).
// Run against the test database: go test -p 1 -run '^$' -bench ApplyMessage ./internal/core/adapters/postgres/
func BenchmarkApplyMessage(b *testing.B) {
	for _, n := range []int{1, 10, 50} {
		b.Run(fmt.Sprintf("ops=%d", n), func(b *testing.B) {
			f, fx := reactSetup(b)
			ctx := context.Background()
			b.ResetTimer()
			for i := range b.N {
				items := make([]reaction.Item, n)
				for j := range items {
					items[j] = tap(fmt.Sprintf("b%d-%d", i, j), 1, benchKeys[j%len(benchKeys)])
				}
				if _, err := f.ApplyMessage(ctx, reactAlice, reactConv, 1, items); err != nil {
					b.Fatal(err)
				}
				if i%20 == 19 { // keep the held history short: this measures n, not history
					b.StopTimer()
					fx.exec(`DELETE FROM react_ops`)
					b.StartTimer()
				}
			}
		})
	}
}

// BenchmarkHeldCounts: one add on a message where the actor already has `history` adds (cleared every 50),
// the read cost item 6 of the notes asks to measure before changing anything.
func BenchmarkHeldCounts(b *testing.B) {
	for _, history := range []int{100, 1000, 10000} {
		b.Run(fmt.Sprintf("history=%d", history), func(b *testing.B) {
			f, fx := reactSetup(b)
			fx.exec(`INSERT INTO react_ops (id, user_id, device_id, client_react_id, conv_id, server_id, react_key, op, status, count)
			         SELECT 4096 * g + 1, 'alice', 'phone', 'h' || g, $1, 1, 'like',
			                CASE WHEN g % 50 = 0 THEN 'clear' ELSE 'add' END, 'ok', 1
			           FROM generate_series(1, $2) g`, reactConv, history)
			ctx := context.Background()
			b.ResetTimer()
			for i := range b.N {
				if _, err := f.ApplyMessage(ctx, reactAlice, reactConv, 1, []reaction.Item{tap(fmt.Sprintf("n%d", i), 1, "heart")}); err != nil {
					b.Fatal(err)
				}
				b.StopTimer()
				fx.exec(`DELETE FROM react_ops WHERE react_key = 'heart'`)
				b.StartTimer()
			}
		})
	}
}

var benchKeys = []string{"like", "heart", "haha", "wow", "sad", "angry"}
