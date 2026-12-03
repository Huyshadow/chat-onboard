package postgres

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// The REACT write path as an append-only log (spec 2026-12-03-react-log-design): a tap is one INSERT
// into react_ops, with no lock on the message row and no total written. These tests read the log with
// SQL, so they say what the rows ARE, not what a Go type calls them.

// opRow is one react_ops row as these tests compare it.
type opRow struct {
	ID     int64
	Client string
	Key    string
	Op     string
	Status string
	Count  int64
}

// opRows reads the ok rows of one user on one message in id order (the log's order).
func (f pgFixture) opRows(user string, sid int64) []opRow {
	f.t.Helper()
	rows, err := f.p.pgx.Query(context.Background(),
		`SELECT id, client_react_id, COALESCE(react_key, ''), op, status, COALESCE(count, -1) FROM react_ops
		  WHERE conv_id = $1 AND server_id = $2 AND user_id = $3 AND status = 'ok' ORDER BY id`, reactConv, sid, user)
	if err != nil {
		f.t.Fatal(err)
	}
	defer rows.Close()
	var out []opRow
	for rows.Next() {
		var r opRow
		if err := rows.Scan(&r.ID, &r.Client, &r.Key, &r.Op, &r.Status, &r.Count); err != nil {
			f.t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

// foldLog sums rows the way a client does (an add is +1, a clear takes its amount off) and the way the
// truth reads (a clear empties the emoji). It reports the first clear whose amount is not what it
// emptied: the proof that the server counted the clear's amount against the adds before it.
func foldLog(rows []opRow) (held map[string]int64, bad string) {
	held = map[string]int64{}
	for _, r := range rows {
		switch r.Op {
		case "add":
			held[r.Key]++
		case "clear":
			if r.Count != held[r.Key] && bad == "" {
				bad = fmt.Sprintf("clear %s (id %d) of %q has amount %d but %d taps were before it", r.Client, r.ID, r.Key, r.Count, held[r.Key])
			}
			held[r.Key] = 0
		}
	}
	return held, bad
}

// captureLog routes slog to a buffer for the test's length and returns it.
func captureLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var mu sync.Mutex
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&lockedWriter{mu: &mu, w: &buf}, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return &buf
}

type lockedWriter struct {
	mu *sync.Mutex
	w  *bytes.Buffer
}

func (l *lockedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}

// TestApplyAddInsertsOneRow: one add is one react_ops row (a seq above 0, amount 1, no rev) and nothing
// else: the message's reaction_revision does not move and no message_reactions row appears.
func TestApplyAddInsertsOneRow(t *testing.T) {
	f, fx := reactSetup(t)
	revBefore := fx.reactionRev(1)
	apply(t, f, reactBob, tap("b1", 1, "like"))
	rows := fx.opRows("bob", 1)
	if len(rows) != 1 || rows[0].ID <= 0 || rows[0].Op != "add" || rows[0].Key != "like" || rows[0].Count != 1 {
		t.Fatalf("react_ops rows = %+v, want one add of like, amount 1, seq > 0", rows)
	}
	if got := fx.n(`SELECT count(*) FROM react_ops WHERE client_react_id = 'b1' AND rev IS NULL`); got != 1 {
		t.Fatalf("rows with no rev = %d, want 1 (log rows have no per-message revision)", got)
	}
	if got := fx.reactionRev(1); got != revBefore {
		t.Fatalf("reaction_revision %d -> %d, a tap must not touch the message row", revBefore, got)
	}
	if got := fx.n(`SELECT count(*) FROM message_reactions`); got != 0 {
		t.Fatalf("message_reactions rows = %d, want 0 (the server keeps no totals)", got)
	}
}

// TestClearAmountIsServerComputed: three adds of like, then a clear whose hint says 1: the row stores 3
// (what the server counted) and react.clear_mismatch is logged. A right hint, or none, logs nothing.
func TestClearAmountIsServerComputed(t *testing.T) {
	f, fx := reactSetup(t)
	logs := captureLog(t)
	apply(t, f, reactAlice, tap("a1", 1, "like"), tap("a2", 1, "like"), tap("a3", 1, "like"))
	c := clearKey("c1", 1, "like")
	c.Amount = 1
	apply(t, f, reactAlice, c)
	rows := fx.opRows("alice", 1)
	if last := rows[len(rows)-1]; last.Client != "c1" || last.Op != "clear" || last.Count != 3 {
		t.Fatalf("clear row = %+v, want amount 3 (counted by the server, not the hint 1)", last)
	}
	if !strings.Contains(logs.String(), "react.clear_mismatch") {
		t.Fatalf("no react.clear_mismatch line for a hint of 1 against 3; log:\n%s", logs.String())
	}

	logs.Reset()
	apply(t, f, reactAlice, tap("a4", 1, "like"), tap("a5", 1, "like"))
	right := clearKey("c2", 1, "like")
	right.Amount = 2
	apply(t, f, reactAlice, right, tap("a6", 1, "like"), clearKey("c3", 1, "like"))
	if strings.Contains(logs.String(), "react.clear_mismatch") {
		t.Fatalf("a right hint, or no hint, logged a mismatch:\n%s", logs.String())
	}
	if rows := fx.opRows("alice", 1); rows[len(rows)-1].Count != 1 {
		t.Fatalf("last clear = %+v, want amount 1", rows[len(rows)-1])
	}
}

// TestClearAllWritesOneRowPerKey: like twice and heart once, then a clear of everything: two clear rows
// (like 2, heart 1), none for what I do not hold. A clear of everything with nothing held is one row of
// amount 0, so a resend replays.
func TestClearAllWritesOneRowPerKey(t *testing.T) {
	f, fx := reactSetup(t)
	apply(t, f, reactAlice, tap("a1", 1, "like"), tap("a2", 1, "heart"), tap("a3", 1, "like"))
	apply(t, f, reactAlice, clearTaps("c1", 1))
	var clears []opRow
	for _, r := range fx.opRows("alice", 1) {
		if r.Op == "clear" {
			clears = append(clears, r)
		}
	}
	if len(clears) != 2 {
		t.Fatalf("clear rows = %+v, want one per emoji held (2)", clears)
	}
	got := map[string]int64{clears[0].Key: clears[0].Count, clears[1].Key: clears[1].Count}
	if fmt.Sprint(got) != "map[heart:1 like:2]" {
		t.Fatalf("clear amounts = %v, want like 2 and heart 1", got)
	}
	held, bad := foldLog(fx.opRows("alice", 1))
	if bad != "" || held["like"] != 0 || held["heart"] != 0 {
		t.Fatalf("after the clear: held %v, %s", held, bad)
	}

	apply(t, f, reactAlice, clearTaps("c2", 1))
	if got := fx.n(`SELECT count(*) FROM react_ops WHERE user_id = 'alice' AND op = 'clear' AND count = 0`); got != 1 {
		t.Fatalf("empty clear rows = %d, want one row of amount 0", got)
	}
}

// TestClearRacesAddSameUser: alice's phone adds like while her laptop clears it, 50 rounds. The advisory
// lock runs them one after the other, so every clear's amount is exactly the adds before it in id order;
// without it a clear can miss a concurrent add and that +1 sticks for good. After each round she holds
// 0 or 1, and the sum of adds minus the sum of clears equals what the fold of the rows in id order gives.
func TestClearRacesAddSameUser(t *testing.T) {
	f, fx := reactSetup(t)
	svc := appreaction.NewService(appreaction.Deps{Store: f})
	for round := 0; round < 50; round++ {
		start := make(chan struct{})
		var wg sync.WaitGroup
		for _, run := range []struct {
			who  reaction.Actor
			item reaction.Item
		}{
			{reactAlice, tap(fmt.Sprint("a-", round), 1, "like")},
			{reactAlice2, clearKey(fmt.Sprint("c-", round), 1, "like")},
		} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				if _, err := svc.ApplyBatch(context.Background(), run.who, reactConv, []reaction.Item{run.item}, 0); err != nil {
					t.Errorf("round %d %s: %v", round, run.item.ClientReactID, err)
				}
			}()
		}
		close(start)
		wg.Wait()
		rows := fx.opRows("alice", 1)
		held, bad := foldLog(rows)
		if bad != "" {
			t.Fatalf("round %d: %s", round, bad)
		}
		var adds, clears int64
		for _, r := range rows {
			if r.Op == "add" {
				adds++
			} else {
				clears += r.Count
			}
		}
		if held["like"] < 0 || held["like"] > 1 || adds-clears != held["like"] {
			t.Fatalf("round %d: held %d, adds %d - clears %d: the clear's amount missed an add", round, held["like"], adds, clears)
		}
	}
}

// TestCrowdNoMessageLock: twenty members tap one message at once while another transaction holds the
// message row FOR SHARE (which a FOR UPDATE would wait behind): all twenty commit, so no tap takes a row
// lock on the message.
func TestCrowdNoMessageLock(t *testing.T) {
	f, fx := reactSetup(t)
	const n = 20
	for i := 0; i < n; i++ {
		fx.AddMember(reactConv, fmt.Sprint("crowd", i))
	}
	holder, err := fx.p.pgx.Begin(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Rollback(context.Background())
	if _, err := holder.Exec(context.Background(), `SELECT 1 FROM messages WHERE conv_id = $1 AND server_id = 1 FOR SHARE`, reactConv); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	svc := appreaction.NewService(appreaction.Deps{Store: f})
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			who := reaction.Actor{User: fmt.Sprint("crowd", i), Device: "pc"}
			if _, err := svc.ApplyBatch(ctx, who, reactConv, []reaction.Item{tap(fmt.Sprint("t", i), 1, "like")}, 0); err != nil {
				t.Errorf("crowd%d: %v (a tap waited on the message row?)", i, err)
			}
		}()
	}
	wg.Wait()
	if got := fx.n(`SELECT count(*) FROM react_ops WHERE conv_id = $1 AND server_id = 1 AND op = 'add' AND status = 'ok'`, reactConv); got != n {
		t.Fatalf("committed taps = %d, want %d", got, n)
	}
}

// TestAdvisoryLockIsPerUserPerMessage: while a transaction holds the advisory lock of (alice, conv, message
// 1), alice's own tap on that message waits, but bob's tap on it and alice's tap on message 2 do not.
func TestAdvisoryLockIsPerUserPerMessage(t *testing.T) {
	f, _ := reactSetup(t)
	holder, err := f.p.pgx.Begin(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Rollback(context.Background())
	if _, err := holder.Exec(context.Background(), `SELECT pg_advisory_xact_lock(hashtextextended('alice:' || $1::bigint || ':' || 1::bigint, 0))`, reactConv); err != nil {
		t.Fatal(err)
	}
	svc := appreaction.NewService(appreaction.Deps{Store: f})
	try := func(who reaction.Actor, it reaction.Item) error {
		ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
		defer cancel()
		_, err := svc.ApplyBatch(ctx, who, reactConv, []reaction.Item{it}, 0)
		return err
	}
	if err := try(reactBob, tap("b", 1, "like")); err != nil {
		t.Fatalf("bob's tap on the same message waited: %v", err)
	}
	if err := try(reactAlice, tap("a2", 2, "like")); err != nil {
		t.Fatalf("alice's tap on another message waited: %v", err)
	}
	if err := try(reactAlice, tap("a1", 1, "like")); err == nil {
		t.Fatal("alice's tap on the locked message did not wait for her advisory lock")
	}
}

// idParts reads the ok and rejected react_ops rows of the actor in id order, with the xid that wrote each.
func (f pgFixture) idParts(user string) (ids, xids []int64) {
	f.t.Helper()
	rows, err := f.p.pgx.Query(context.Background(),
		`SELECT id, txid::text::bigint FROM react_ops WHERE user_id = $1 ORDER BY id`, user)
	if err != nil {
		f.t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var id, x int64
		if err := rows.Scan(&id, &x); err != nil {
			f.t.Fatal(err)
		}
		ids, xids = append(ids, id), append(xids, x)
	}
	return ids, xids
}

// TestApplyMessageIDsFollowTxid: a new row's id is txid * 4096 + its ordinal in the transaction, so the
// seq order of the log is the order the transactions started writing (the log read relies on it). Every
// row of a message's transaction takes the next ordinal: adds, a rejected op and each row of a clear of
// everything. A later transaction has a higher id than every row of an earlier one, and a resend
// answers the stored ids without writing.
func TestApplyMessageIDsFollowTxid(t *testing.T) {
	f, fx := reactSetup(t)
	batch := []reaction.Item{tap("o-1", 1, "like"), tap("o-2", 1, "no-such-react"), tap("o-3", 1, "heart"), clearTaps("o-4", 1)}
	first := apply(t, f, reactBob, batch...)
	ids, xids := fx.idParts("bob")
	if len(ids) != 5 { // add like, rejected, add heart, a clear row per emoji (2)
		t.Fatalf("rows = %d, want 5 (%v)", len(ids), ids)
	}
	for i, id := range ids {
		if want := xids[i]*4096 + int64(i); id != want || xids[i] != xids[0] {
			t.Fatalf("row %d: id %d txid %d, want id %d = txid*4096+%d in ONE transaction", i, id, xids[i], want, i)
		}
	}
	second := apply(t, f, reactBob, tap("o-5", 2, "like"))
	if second.Ops[0].Seq <= ids[len(ids)-1] {
		t.Fatalf("a later transaction's seq %d must be above the earlier one's %d", second.Ops[0].Seq, ids[len(ids)-1])
	}
	again := apply(t, f, reactBob, batch...)
	// (A rejected op's first answer has no seq; its replay answers the stored row's id.)
	for i, id := range []int{0, 2, 3} {
		if again.Ops[id].Seq != first.Ops[id].Seq {
			t.Fatalf("op %d: resend answered seq %d, first %d", i, again.Ops[id].Seq, first.Ops[id].Seq)
		}
	}
	if again.Ops[1].Seq != ids[1] || fx.n(`SELECT count(*) FROM react_ops WHERE user_id = 'bob'`) != 6 {
		t.Fatalf("resend answered %v (rejected op %d), want the stored ids and no new rows", seqs(again), ids[1])
	}
}

// TestApplyBatchRowLimit: one transaction numbers its rows 0..4095, so a message's ops in one batch are
// capped at 4096. The use case refuses more as a bad request before anything is decided; the store refuses a
// transaction that would write more rows (a clear of everything is one row per emoji) the same way and
// writes none of them. Exactly 4096 is fine.
func TestApplyBatchRowLimit(t *testing.T) {
	f, fx := reactSetup(t)
	svc := appreaction.NewService(appreaction.Deps{Store: f})
	items := func(n int) []reaction.Item {
		out := make([]reaction.Item, n)
		for i := range out {
			out[i] = tap(fmt.Sprint("lim-", i), 1, "like")
		}
		return out
	}
	if _, err := svc.ApplyBatch(context.Background(), reactBob, reactConv, items(reaction.MaxRowsPerTx+1), 0); !errors.Is(err, appreaction.ErrBadRequest) {
		t.Fatalf("4097 ops on one message: err = %v, want ErrBadRequest", err)
	}
	if n := fx.n(`SELECT count(*) FROM react_ops`); n != 0 {
		t.Fatalf("a refused batch wrote %d rows", n)
	}
	// The store's own guard, past the use case.
	if _, err := f.ApplyMessage(context.Background(), reactBob, reactConv, 1, items(reaction.MaxRowsPerTx+1)); !errors.Is(err, appreaction.ErrBadRequest) {
		t.Fatalf("store, 4097 rows: err = %v, want ErrBadRequest", err)
	}
	if n := fx.n(`SELECT count(*) FROM react_ops`); n != 0 {
		t.Fatalf("the store wrote %d rows of a transaction it refused", n)
	}
	if _, err := svc.ApplyBatch(context.Background(), reactBob, reactConv, items(reaction.MaxRowsPerTx), 0); err != nil {
		t.Fatalf("4096 ops: %v", err)
	}
	ids, xids := fx.idParts("bob")
	if len(ids) != reaction.MaxRowsPerTx || ids[len(ids)-1] != xids[0]*4096+reaction.MaxRowsPerTx-1 {
		t.Fatalf("4096 ops: %d rows, last id %d", len(ids), ids[len(ids)-1])
	}
}

// TestApplyMessageTakesLockBeforeXid: the id order of ONE user's rows on one message must be the order their
// transactions decided, because a clear counts the adds before it by id. The advisory lock is what orders
// them, and the xid (so the id) is taken at the first write: if anything wrote before the lock, a transaction
// could get the lower xid and the later turn, and its rows would sort before rows it was decided after.
// So the lock is the first thing a transaction does. A held lock leaves ApplyMessage waiting; at that moment
// it must have no xid yet.
func TestApplyMessageTakesLockBeforeXid(t *testing.T) {
	f, fx := reactSetup(t)
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock(hashtextextended($1, 0))`, fmt.Sprintf("bob:%d:1", reactConv)); err != nil {
		t.Fatal(err)
	}
	// A device never seen before: registering it is a write, the case where an xid would come early.
	fresh := reaction.Actor{User: "bob", Device: fmt.Sprint("fresh-", time.Now().UnixNano())}
	done := make(chan error, 1)
	go func() {
		_, err := f.ApplyMessage(ctx, fresh, reactConv, 1, []reaction.Item{tap("lk-1", 1, "like")})
		done <- err
	}()
	deadline := time.Now().Add(5 * time.Second)
	for waiting := 0; waiting == 0; {
		waiting = fx.n(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`)
		if time.Now().After(deadline) {
			t.Fatal("ApplyMessage never waited for the advisory lock")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if n := fx.n(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory' AND backend_xid IS NOT NULL`); n != 0 {
		t.Fatalf("%d transaction(s) hold an xid while waiting for the lock: they wrote before locking", n)
	}
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_unlock(hashtextextended($1, 0))`, fmt.Sprintf("bob:%d:1", reactConv)); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
