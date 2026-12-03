package postgres

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/reaction"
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
