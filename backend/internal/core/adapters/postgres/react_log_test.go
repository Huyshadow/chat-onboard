package postgres

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// The react log read (spec 2026-12-03-react-log-design, "Server"): Frames.Log answers
// GET /reacts/log. These tests write rows with SQL or through the REACT path and read them back with the
// real Frames.Log; the open-transaction test uses two real connections, because the whole point of the
// txid filter is what Postgres does with a transaction that has not committed.

// logRows inserts n ok rows of user bob on message 1 of reactConv in ONE statement, with ids made the way
// the writer makes them (txid * 4096 + ordinal), so they are consecutive, and returns the ids in order.
func (f pgFixture) logRows(n int) []int64 {
	f.t.Helper()
	f.exec(`INSERT INTO devices (user_id, device_id) VALUES ('bob', 'laptop') ON CONFLICT DO NOTHING`)
	rows, err := f.p.pgx.Query(context.Background(),
		`INSERT INTO react_ops (id, user_id, device_id, client_react_id, conv_id, server_id, react_key, op, status, count)
		 SELECT `+opIDExpr+` + (g - 1), 'bob', 'laptop', 'lr-' || gen_random_uuid(), $1, 1, 'like', 'add', 'ok', 1
		   FROM generate_series(1, $2) g
		 RETURNING id`, reactConv, n)
	if err != nil {
		f.t.Fatal(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		f.t.Fatal(err)
	}
	return ids
}

// readLog is Frames.Log as bob, the member of reactConv, failing the test on an error. It retries while
// fewer than want rows come back, for up to 3 s: the txid filter holds a row back while ANY transaction of
// the Postgres server (the demo stack's cores write to their own database of the same server) is older
// than it, a delay that clears in milliseconds. The assertions after it are exact.
func readLog(t *testing.T, f *Frames, user string, since int64, limit, want int) reaction.LogPage {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		page, err := f.Log(context.Background(), user, reactConv, since, limit)
		if err != nil {
			t.Fatalf("Log(%s, since %d, limit %d): %v", user, since, limit, err)
		}
		if len(page.Rows) >= want || time.Now().After(deadline) {
			return page
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func seqsOf(p reaction.LogPage) []int64 {
	out := make([]int64, len(p.Rows))
	for i, r := range p.Rows {
		out[i] = r.Seq
	}
	return out
}

// TestLogReturnsRowsAfterSince: five rows written by REACT, a pull since the second returns the last
// three, in order and with what the client needs to apply them; the page is not cut and last_seq is the
// seq of the last row.
func TestLogReturnsRowsAfterSince(t *testing.T) {
	f, fx := reactSetup(t)
	apply(t, f, reactBob, tap("l1", 1, "like"), tap("l2", 1, "like"), tap("l3", 1, "heart"), tap("l4", 2, "like"), clearKey("l5", 2, "like"))
	ids := make([]int64, 0, 5)
	for _, id := range []string{"l1", "l2", "l3", "l4", "l5"} {
		ids = append(ids, fx.seqOfRow(id))
	}

	page := readLog(t, f, "alice", ids[1], 500, 3)
	if page.Status != reaction.LogStatusOK || page.More || fmt.Sprint(seqsOf(page)) != fmt.Sprint(ids[2:]) {
		t.Fatalf("page = %+v, want OK, not more, seqs %v", page, ids[2:])
	}
	if page.LastSeq != ids[4] || page.LogStartSeq != ids[0] {
		t.Fatalf("last_seq %d log_start_seq %d, want %d and %d", page.LastSeq, page.LogStartSeq, ids[4], ids[0])
	}
	heart, like, clear := page.Rows[0], page.Rows[1], page.Rows[2]
	if heart.User != "bob" || heart.Key != "heart" || heart.Op != reaction.OpAdd || heart.Amount != 1 || heart.ServerID != 1 || heart.At.IsZero() {
		t.Errorf("row 3 = %+v, want bob's add of heart on message 1", heart)
	}
	if like.ServerID != 2 || like.Op != reaction.OpAdd {
		t.Errorf("row 4 = %+v, want an add on message 2", like)
	}
	if clear.Op != reaction.OpClear || clear.Key != "like" || clear.Amount != 1 {
		t.Errorf("row 5 = %+v, want a clear of like that removed 1 tap", clear)
	}

	// Nothing new: no rows, and last_seq stays at since (the client's cursor never moves past what it read).
	tail := readLog(t, f, "alice", ids[4], 500, 0)
	if tail.Status != reaction.LogStatusOK || len(tail.Rows) != 0 || tail.More || tail.LastSeq != ids[4] {
		t.Fatalf("tail page = %+v, want OK, empty, last_seq %d", tail, ids[4])
	}
}

// TestLogLeavesOutRejectedRows: a refused op is a react_ops row (it keeps the dedupe answer) but never part
// of the log: a client must not apply it.
func TestLogLeavesOutRejectedRows(t *testing.T) {
	f, fx := reactSetup(t)
	apply(t, f, reactBob, tap("ok-1", 1, "like"))
	apply(t, f, reactBob, tap("no-1", 1, "no-such-react"))
	apply(t, f, reactBob, tap("ok-2", 1, "like"))
	if fx.n(`SELECT count(*) FROM react_ops WHERE status = 'rejected'`) != 1 {
		t.Fatal("setup: want one rejected row")
	}
	first := fx.seqOfRow("ok-1")
	page := readLog(t, f, "alice", first-1, 500, 2)
	if fmt.Sprint(seqsOf(page)) != fmt.Sprint([]int64{first, fx.seqOfRow("ok-2")}) {
		t.Fatalf("seqs = %v, want the two ok rows only", seqsOf(page))
	}
}

// TestLogPages: 1200 rows, limit 500: 500, 500 then 200 rows, `more` true, true, false; the pages join
// without a gap or a repeat, and a page that ends exactly at the limit is not `more`.
func TestLogPages(t *testing.T) {
	f, fx := reactSetup(t)
	ids := fx.logRows(1200)

	since := ids[0] - 1
	var got []int64
	for i, want := range []struct {
		n    int
		more bool
	}{{500, true}, {500, true}, {200, false}} {
		page := readLog(t, f, "alice", since, 500, want.n)
		if page.Status != reaction.LogStatusOK || len(page.Rows) != want.n || page.More != want.more {
			t.Fatalf("page %d: status %q, %d rows, more %v; want %d rows, more %v", i, page.Status, len(page.Rows), page.More, want.n, want.more)
		}
		if page.LastSeq != page.Rows[len(page.Rows)-1].Seq {
			t.Fatalf("page %d: last_seq %d, want the last row's %d", i, page.LastSeq, page.Rows[len(page.Rows)-1].Seq)
		}
		got = append(got, seqsOf(page)...)
		since = page.LastSeq
	}
	if fmt.Sprint(got) != fmt.Sprint(ids) {
		t.Fatalf("the three pages are not the 1200 rows in order (got %d rows)", len(got))
	}

	// Exactly limit rows left: not more. One more than limit: more.
	exact := readLog(t, f, "alice", ids[1196], 3, 3)
	if len(exact.Rows) != 3 || exact.More {
		t.Fatalf("exactly limit rows left: %d rows, more %v, want 3, false", len(exact.Rows), exact.More)
	}
	over := readLog(t, f, "alice", ids[1195], 3, 3)
	if len(over.Rows) != 3 || !over.More || over.LastSeq != ids[1198] {
		t.Fatalf("one over the limit: %d rows, more %v, last_seq %d; want 3, true, %d", len(over.Rows), over.More, over.LastSeq, ids[1198])
	}
}

// TestLogHoldsBackOpenTx: the id of a row is taken at INSERT, its visibility comes at COMMIT. Transaction A
// inserts row N and stays open, transaction B inserts N+1 and commits. A pull since N-1 must return nothing
// from N on (a reader that returned N+1 and moved its cursor there would never see N). When A commits,
// the next pull returns N and N+1. Two real connections: nothing here is mocked. The held row is logged
// at debug as react.pull_held_by_xmin.
func TestLogHoldsBackOpenTx(t *testing.T) {
	f, fx := reactSetup(t)
	ctx := context.Background()
	fx.logRows(1) // the oldest row of the chat: before everything below
	fx.exec(`INSERT INTO devices (user_id, device_id) VALUES ('carol', 'pc') ON CONFLICT DO NOTHING`)

	// testenv.URL, not PGURL: PGURL would reset the database and erase the rows just written.
	connA, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer connA.Close(ctx)
	txA, err := connA.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer txA.Rollback(ctx) // no-op once committed
	const ins = `INSERT INTO react_ops (id, user_id, device_id, client_react_id, conv_id, server_id, react_key, op, status, count)
	             VALUES (` + opIDExpr + ` + 0, $1, $2, $3, $4, 1, 'like', 'add', 'ok', 1) RETURNING id`
	var n, n1 int64
	if err := txA.QueryRow(ctx, ins, "carol", "pc", "open-1", reactConv).Scan(&n); err != nil {
		t.Fatal(err)
	}
	// B is the pool's connection: it commits at once.
	if err := f.p.pgx.QueryRow(ctx, ins, "bob", "laptop", "late-1", reactConv).Scan(&n1); err != nil {
		t.Fatal(err)
	}
	if n1 <= n {
		t.Fatalf("setup: B's row %d must come after A's %d", n1, n)
	}

	logs := captureLog(t)
	page, err := f.Log(ctx, "alice", reactConv, n-1, 500)
	if err != nil {
		t.Fatal(err)
	}
	if page.Status != reaction.LogStatusOK || len(page.Rows) != 0 || page.More || page.LastSeq != n-1 {
		t.Fatalf("with A open: %+v, want no rows and last_seq %d (never past a held row)", page, n-1)
	}
	if !strings.Contains(logs.String(), "react.pull_held_by_xmin") || !strings.Contains(logs.String(), "held=1") ||
		!strings.Contains(logs.String(), fmt.Sprintf("conv=%d", reactConv)) || !strings.Contains(logs.String(), fmt.Sprintf("since=%d", n-1)) {
		t.Fatalf("want a react.pull_held_by_xmin line with conv, since and held=1 in:\n%s", logs.String())
	}

	if err := txA.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	page = readLog(t, f, "alice", n-1, 500, 2)
	if fmt.Sprint(seqsOf(page)) != fmt.Sprint([]int64{n, n1}) || page.LastSeq != n1 {
		t.Fatalf("after A commits: seqs %v last_seq %d, want %v and %d", seqsOf(page), page.LastSeq, []int64{n, n1}, n1)
	}
}

// TestLogResyncWhenPruned: rows 1..10 of the chat, rows 1..5 pruned by the real retention job. A client
// whose since is 2 has lost rows 3..5: RESYNC_REQUIRED with the log's start (6) and its end (10), and no
// rows. A client at since 5 (the row before the start) has lost nothing.
func TestLogResyncWhenPruned(t *testing.T) {
	f, fx := reactSetup(t)
	ids := fx.logRows(10)
	fx.exec(`UPDATE react_ops SET created_at = now() - interval '8 days' WHERE id = ANY ($1)`, ids[:5])
	if p, err := f.PruneReactLog(context.Background(), time.Now().Add(-reaction.LogRetention), 5000); err != nil || p.Rows != 5 {
		t.Fatalf("prune = %+v, %v, want 5 rows", p, err)
	}

	if got := fx.n(`SELECT react_pruned_seq FROM conversations WHERE conv_id = $1`, reactConv); int64(got) != ids[4] {
		t.Fatalf("react_pruned_seq = %d, want %d (the newest row pruned)", got, ids[4])
	}

	page := readLog(t, f, "alice", ids[1], 500, 0)
	if page.Status != reaction.LogStatusResync || len(page.Rows) != 0 || page.LogStartSeq != ids[5] || page.LastSeq != ids[9] {
		t.Fatalf("since 2: %+v, want RESYNC_REQUIRED, no rows, log_start_seq %d, last_seq %d", page, ids[5], ids[9])
	}
	page = readLog(t, f, "alice", ids[3], 500, 0)
	if page.Status != reaction.LogStatusResync {
		t.Fatalf("since 4 (row 5 is lost): status %q, want RESYNC_REQUIRED", page.Status)
	}
	page = readLog(t, f, "alice", ids[4], 500, 5)
	if page.Status != reaction.LogStatusOK || fmt.Sprint(seqsOf(page)) != fmt.Sprint(ids[5:]) || page.LogStartSeq != ids[5] {
		t.Fatalf("since 5 (the last pruned row): %+v, want OK with rows 6..10 and log_start_seq %d", page, ids[5])
	}
}

// TestLogEmptyChat: a chat with no rows answers OK with no rows; log_start_seq is last_seq + 1 (the log
// keeps nothing, so no cursor is older than it) and last_seq is the caller's since.
func TestLogEmptyChat(t *testing.T) {
	f, _ := reactSetup(t)
	page := readLog(t, f, "alice", 7, 500, 0)
	if page.Status != reaction.LogStatusOK || len(page.Rows) != 0 || page.More || page.LastSeq != 7 || page.LogStartSeq != 8 {
		t.Fatalf("empty chat: %+v, want OK, no rows, last_seq 7, log_start_seq 8", page)
	}
}

// TestLogForbiddenForNonMember: somebody who never was a member, and one who left, get FORBIDDEN and
// no rows, however old their since.
func TestLogForbiddenForNonMember(t *testing.T) {
	f, fx := reactSetup(t)
	fx.logRows(3)
	for _, user := range []string{"dave", "carol"} {
		if user == "carol" {
			fx.RemoveMember(reactConv, "carol")
		}
		page := readLog(t, f, user, 0, 500, 0)
		if page.Status != reaction.LogStatusForbidden || len(page.Rows) != 0 {
			t.Fatalf("%s: %+v, want FORBIDDEN and no rows", user, page)
		}
	}
}

// TestReactLoggedIsDebug: react.logged is one line per tap, so it is debug: a core at the default info
// level writes nothing for a tap (the per-tap lines would be the cost of the cost measurement).
func TestReactLoggedIsDebug(t *testing.T) {
	f, _ := reactSetup(t)
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelInfo})))
	t.Cleanup(func() { slog.SetDefault(prev) })
	apply(t, f, reactBob, tap("dbg-1", 1, "like"))
	if strings.Contains(buf.String(), "react.logged") {
		t.Fatalf("react.logged at info level:\n%s", buf.String())
	}
	logs := captureLog(t) // debug: the line is still written
	apply(t, f, reactBob, tap("dbg-2", 1, "like"))
	if !strings.Contains(logs.String(), "level=DEBUG msg=react.logged") {
		t.Fatalf("react.logged is not a debug line:\n%s", logs.String())
	}
}

// TestLogNeverPrunedChatSinceZero: the seq is a global number, so the first row of a chat is nowhere near 1.
// A client that has read nothing (since 0) of a chat that was never pruned gets a normal page, not a
// RESYNC_REQUIRED: only a prune moves the chat's watermark (react_pruned_seq).
func TestLogNeverPrunedChatSinceZero(t *testing.T) {
	f, fx := reactSetup(t)
	ids := fx.logRows(3)
	if ids[0] < 1000 {
		t.Fatalf("setup: first id %d is not far from 1", ids[0])
	}
	page := readLog(t, f, "alice", 0, 500, 3)
	if page.Status != reaction.LogStatusOK || fmt.Sprint(seqsOf(page)) != fmt.Sprint(ids) || page.LogStartSeq != ids[0] {
		t.Fatalf("since 0 on a never-pruned chat: %+v, want OK with the 3 rows and log_start_seq %d", page, ids[0])
	}
}

// TestLogNoLossWhenLowerXidCommitsFirst: transaction A takes its xid first and B second. B inserts its row
// and A then inserts three, so with a sequence B would hold the LOWER number; A commits first. A reader
// that returned A's rows and moved its cursor past them would skip B's row for good. With ids made from
// the xid (txid * 4096 + ordinal) every row that appears later has a higher seq than everything already
// returned, so the cursor is safe: each row comes back exactly once across the pulls.
func TestLogNoLossWhenLowerXidCommitsFirst(t *testing.T) {
	f, fx := reactSetup(t)
	ctx := context.Background()
	fx.logRows(1)
	fx.exec(`INSERT INTO devices (user_id, device_id) VALUES ('carol', 'pc') ON CONFLICT DO NOTHING`)

	open := func() pgx.Tx {
		conn, err := pgx.Connect(ctx, testenv.URL(t))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.Close(ctx) })
		tx, err := conn.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { tx.Rollback(ctx) })
		return tx
	}
	const ins = `INSERT INTO react_ops (id, user_id, device_id, client_react_id, conv_id, server_id, react_key, op, status, count)
	             VALUES (` + opIDExpr + ` + $1::bigint, $2, $3, $4, $5, 1, 'like', 'add', 'ok', 1) RETURNING id`
	txA := open()
	var xa, xb int64
	if err := txA.QueryRow(ctx, `SELECT pg_current_xact_id()::text::bigint`).Scan(&xa); err != nil { // A's xid, first
		t.Fatal(err)
	}
	txB := open()
	var seqB int64
	if err := txB.QueryRow(ctx, ins, 0, "bob", "laptop", "b-1", reactConv).Scan(&seqB); err != nil { // B's row first
		t.Fatal(err)
	}
	if err := txB.QueryRow(ctx, `SELECT pg_current_xact_id()::text::bigint`).Scan(&xb); err != nil || xb <= xa {
		t.Fatalf("setup: B's xid %d must come after A's %d (%v)", xb, xa, err)
	}
	var seqA []int64
	for i := 0; i < 3; i++ {
		var id int64
		if err := txA.QueryRow(ctx, ins, i, "carol", "pc", fmt.Sprint("a-", i), reactConv).Scan(&id); err != nil {
			t.Fatal(err)
		}
		seqA = append(seqA, id)
	}
	for _, a := range seqA {
		if a >= seqB {
			t.Fatalf("A's seqs %v must all be below B's %d: ids follow the xid, not the order of the INSERTs", seqA, seqB)
		}
	}

	if err := txA.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	first := readLog(t, f, "alice", 0, 500, 4) // the baseline row and A's three; B is still open
	got := seqsOf(first)
	if first.Status != reaction.LogStatusOK || len(got) != 4 || fmt.Sprint(got[1:]) != fmt.Sprint(seqA) {
		t.Fatalf("after A commits: %+v, want OK with the baseline row and A's rows %v", first, seqA)
	}
	if err := txB.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	second := readLog(t, f, "alice", first.LastSeq, 500, 1)
	if second.Status != reaction.LogStatusOK || fmt.Sprint(seqsOf(second)) != fmt.Sprint([]int64{seqB}) {
		t.Fatalf("after B commits, from last_seq %d: %+v, want exactly B's row %d (a lost row)", first.LastSeq, second, seqB)
	}
	seen := map[int64]int{}
	for _, s := range append(got, seqsOf(second)...) {
		seen[s]++
	}
	if len(seen) != 5 {
		t.Fatalf("rows seen = %v, want 5 distinct", seen)
	}
	for s, n := range seen {
		if n != 1 {
			t.Errorf("seq %d came back %d times", s, n)
		}
	}
}
