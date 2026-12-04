package postgres

import (
	"context"
	"errors"
	"fmt"
	"github.com/huydang/backend/internal/platform/observability"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/jackc/pgx/v5"
)

// The members of the REACT batch tests: alice, bob and carol are in conv reactConv, which holds
// messages 1 and 2 (sent by alice's phone). dave is nobody's member.
const reactConv = 91

var (
	reactAlice  = reaction.Actor{User: "alice", Device: "phone"}
	reactAlice2 = reaction.Actor{User: "alice", Device: "laptop"}
	reactBob    = reaction.Actor{User: "bob", Device: "laptop"}
	reactCarol  = reaction.Actor{User: "carol", Device: "pc"}
	reactDave   = reaction.Actor{User: "dave", Device: "pc"}
)

func reactSetup(t testing.TB) (*Frames, pgFixture) {
	t.Helper()
	f, fx := openFrames(t)
	for _, u := range []string{"alice", "bob", "carol"} {
		fx.AddMember(reactConv, u)
	}
	fx.AddMessage(reactConv, 1)
	fx.AddMessage(reactConv, 2)
	return f, fx
}

func tap(id string, sid int64, key string) reaction.Item {
	return reaction.Item{ClientReactID: id, ServerID: sid, ReactKey: key, Op: reaction.OpAdd}
}

func clearTaps(id string, sid int64) reaction.Item {
	return reaction.Item{ClientReactID: id, ServerID: sid, Op: reaction.OpClear}
}

func clearKey(id string, sid int64, key string) reaction.Item {
	return reaction.Item{ClientReactID: id, ServerID: sid, ReactKey: key, Op: reaction.OpClear}
}

// apply runs one batch through the service (no fan-out) and fails the test on an error.
func apply(t *testing.T, f *Frames, a reaction.Actor, items ...reaction.Item) appreaction.BatchResult {
	t.Helper()
	return applyOver(t, f, a, 0, items...)
}

func applyOver(t *testing.T, f *Frames, a reaction.Actor, over time.Duration, items ...reaction.Item) appreaction.BatchResult {
	t.Helper()
	res, err := appreaction.NewService(appreaction.Deps{Store: f}).ApplyBatch(context.Background(), a, reactConv, items, over)
	if err != nil {
		t.Fatalf("ApplyBatch(%s %+v): %v", a.User, items, err)
	}
	return res
}

// n runs a count query.
func (f pgFixture) n(query string, args ...any) int {
	f.t.Helper()
	var n int
	if err := f.p.pgx.QueryRow(context.Background(), query, args...).Scan(&n); err != nil {
		f.t.Fatalf("%s: %v", query, err)
	}
	return n
}

// seqs are the seqs of a batch's answers, in op order.
func seqs(res appreaction.BatchResult) []int64 {
	out := make([]int64, len(res.Ops))
	for i, o := range res.Ops {
		out[i] = o.Seq
	}
	return out
}

// seqOfRow is the id of the react_ops row of client id (the answer's seq must be it).
func (f pgFixture) seqOfRow(id string) int64 {
	f.t.Helper()
	var seq int64
	if err := f.p.pgx.QueryRow(context.Background(), `SELECT id FROM react_ops WHERE client_react_id = $1`, id).Scan(&seq); err != nil {
		f.t.Fatalf("react_ops row %s: %v", id, err)
	}
	return seq
}

// wantHeld checks what user holds on message sid by folding the log: emoji -> taps, nothing else.
func wantHeld(t *testing.T, fx pgFixture, user string, sid int64, want map[string]int64) {
	t.Helper()
	held, bad := foldLog(fx.opRows(user, sid))
	if bad != "" {
		t.Fatalf("%s's log on %d: %s", user, sid, bad)
	}
	for k, v := range held {
		if v == 0 {
			delete(held, k)
		}
	}
	if fmt.Sprint(held) != fmt.Sprint(want) {
		t.Fatalf("%s holds %v on message %d, want %v", user, held, sid, want)
	}
}

// TestApplyBatchOpsCarrySeqs: every op of an OK batch is answered with the seq of its own react_ops row, and
// seqs only grow. (The old ACK carried the message's counts; the server keeps none now.)
func TestApplyBatchOpsCarrySeqs(t *testing.T) {
	f, fx := reactSetup(t)
	first := apply(t, f, reactAlice, tap("a1", 1, "like"), tap("a2", 1, "like"))
	apply(t, f, reactBob, tap("b1", 1, "heart"))
	res := apply(t, f, reactAlice, tap("a3", 1, "heart"))
	if res.Status != appreaction.StatusOK || len(res.Ops) != 1 || len(res.Rejected) != 0 {
		t.Fatalf("result = %+v", res)
	}
	if res.Ops[0].ClientReactID != "a3" || res.Ops[0].Status != reaction.StatusOK || res.Ops[0].Seq != fx.seqOfRow("a3") {
		t.Fatalf("op = %+v, want a3 ok with the seq of its row (%d)", res.Ops[0], fx.seqOfRow("a3"))
	}
	if got := seqs(first); got[0] != fx.seqOfRow("a1") || got[1] != fx.seqOfRow("a2") || got[0] >= got[1] || got[1] >= fx.seqOfRow("b1") || fx.seqOfRow("b1") >= res.Ops[0].Seq {
		t.Fatalf("seqs %v, b1 %d, a3 %d: want one per op, increasing in commit order", got, fx.seqOfRow("b1"), res.Ops[0].Seq)
	}
	wantHeld(t, fx, "alice", 1, map[string]int64{"like": 2, "heart": 1})
}

// TestApplyBatchOneResultPerOp: 3 ops over 2 messages answer 3 ops in the batch's order and signal each
// changed message once, with the highest seq written to it.
func TestApplyBatchOneResultPerOp(t *testing.T) {
	f, fx := reactSetup(t)
	res := apply(t, f, reactAlice, tap("a", 2, "like"), tap("b", 1, "like"), tap("c", 2, "heart"))
	if len(res.Ops) != 3 || res.Ops[0].ClientReactID != "a" || res.Ops[1].ClientReactID != "b" || res.Ops[2].ClientReactID != "c" {
		t.Fatalf("ops = %+v, want [a b c]", res.Ops)
	}
	for _, o := range res.Ops {
		if o.Seq != fx.seqOfRow(o.ClientReactID) {
			t.Fatalf("op %s answers seq %d, its row is %d", o.ClientReactID, o.Seq, fx.seqOfRow(o.ClientReactID))
		}
	}
	if len(res.Signals) != 2 || res.Signals[0].Msg != 2 || res.Signals[0].Seq != res.Ops[2].Seq || res.Signals[1].Msg != 1 || res.Signals[1].Seq != res.Ops[1].Seq {
		t.Fatalf("signals = %+v, want message 2 at seq %d then message 1 at seq %d", res.Signals, res.Ops[2].Seq, res.Ops[1].Seq)
	}
}

// TestApplyBatchEmptyClearRecordedNoSignal: an empty clear is OK, writes an amount-0 row (so a resend
// replays), and signals nothing.
func TestApplyBatchEmptyClearRecordedNoSignal(t *testing.T) {
	f, fx := reactSetup(t)
	apply(t, f, reactBob, tap("b", 1, "like"))
	for _, it := range []reaction.Item{clearTaps("c1", 1), clearKey("c2", 1, "heart")} {
		res := apply(t, f, reactAlice, it)
		if res.Status != appreaction.StatusOK || len(res.Rejected) != 0 || len(res.Signals) != 0 || len(res.Ops) != 1 || res.Ops[0].Seq != fx.seqOfRow(it.ClientReactID) {
			t.Fatalf("empty clear %+v = %+v", it, res)
		}
	}
	if got := fx.n(`SELECT count(*) FROM react_ops WHERE user_id = 'alice' AND status = 'ok' AND op = 'clear' AND count = 0`); got != 2 {
		t.Fatalf("react_ops rows of alice = %d, want 2 (both empty clears recorded, amount 0)", got)
	}
}

// TestApplyBatchEmptyClearResendIsReplay: alice's phone clears an emoji it does not have; her laptop
// then adds that emoji; a lost-ACK resend of the phone's clear is a replay (the same seq) and must not
// clear what the laptop added.
func TestApplyBatchEmptyClearResendIsReplay(t *testing.T) {
	f, fx := reactSetup(t)
	first := apply(t, f, reactAlice, clearKey("c", 1, "like"))
	apply(t, f, reactAlice2, tap("l", 1, "like"))
	again := apply(t, f, reactAlice, clearKey("c", 1, "like"))
	if again.Status != appreaction.StatusOK || len(again.Rejected) != 0 || len(again.Signals) != 0 || again.Ops[0].Seq != first.Ops[0].Seq {
		t.Fatalf("resend = %+v, want a replay of seq %d", again, first.Ops[0].Seq)
	}
	wantHeld(t, fx, "alice", 1, map[string]int64{"like": 1})
}

// TestApplyBatchClearOneEmoji: clear + emoji removes that emoji only (amount: what I held of it), clear
// without removes all of mine.
func TestApplyBatchClearOneEmoji(t *testing.T) {
	f, fx := reactSetup(t)
	apply(t, f, reactAlice, tap("a1", 1, "like"), tap("a2", 1, "heart"), tap("a3", 1, "like"))
	apply(t, f, reactAlice, clearKey("c1", 1, "like"))
	if got := fx.n(`SELECT count FROM react_ops WHERE client_react_id = 'c1'`); got != 2 {
		t.Fatalf("clear of like removed %d, want 2", got)
	}
	wantHeld(t, fx, "alice", 1, map[string]int64{"heart": 1})
	apply(t, f, reactAlice, clearTaps("c2", 1))
	wantHeld(t, fx, "alice", 1, map[string]int64{})
	// Taps after a clear count from zero again.
	apply(t, f, reactAlice, tap("a4", 1, "like"))
	wantHeld(t, fx, "alice", 1, map[string]int64{"like": 1})
}

// TestApplyBatchNoUserUpdatesNoOutbox: reactions are off the pts log and the outbox.
func TestApplyBatchNoUserUpdatesNoOutbox(t *testing.T) {
	f, fx := reactSetup(t)
	fx.Delivered(reactConv) // the setup messages' own outbox rows
	before := fx.n(`SELECT count(*) FROM user_updates`)
	res := apply(t, f, reactAlice, tap("a", 1, "like"))
	if res.Ops[0].Seq <= 0 {
		t.Fatalf("result = %+v", res)
	}
	if got := fx.n(`SELECT count(*) FROM user_updates`); got != before {
		t.Fatalf("user_updates rows %d -> %d, a react wrote to the log", before, got)
	}
	if got := fx.n(`SELECT count(*) FROM outbox WHERE conv_id = $1`, reactConv); got != 0 {
		t.Fatalf("outbox rows = %d, want 0", got)
	}
}

// TestReplayAnswersSameSeq (P4): the same batch again answers the same seq per op, writes no row and signals
// nothing. A resend after another member tapped still answers the first commit's seq. A batch of one replayed
// op and one new op answers the old seq and a newer one.
func TestReplayAnswersSameSeq(t *testing.T) {
	f, fx := reactSetup(t)
	first := apply(t, f, reactAlice, tap("a", 1, "like"), tap("b", 1, "heart"))
	rows := fx.n(`SELECT count(*) FROM react_ops`)
	again := apply(t, f, reactAlice, tap("a", 1, "like"), tap("b", 1, "heart"))
	if again.Status != appreaction.StatusOK || len(again.Signals) != 0 || len(again.Rejected) != 0 || !slices.Equal(seqs(again), seqs(first)) {
		t.Fatalf("resend = %+v, want seqs %v and no signal", again, seqs(first))
	}
	apply(t, f, reactBob, tap("c", 1, "like"))
	late := apply(t, f, reactAlice, tap("a", 1, "like"))
	if late.Ops[0].Seq != first.Ops[0].Seq {
		t.Fatalf("late resend answers seq %d, want the first commit's %d", late.Ops[0].Seq, first.Ops[0].Seq)
	}
	mixed := apply(t, f, reactAlice, tap("a", 1, "like"), tap("d", 1, "like"))
	if mixed.Ops[0].Seq != first.Ops[0].Seq || mixed.Ops[1].Seq != fx.seqOfRow("d") || mixed.Ops[1].Seq <= fx.seqOfRow("c") || len(mixed.Signals) != 1 {
		t.Fatalf("mixed batch = %+v, want a's old seq, d's new seq and one signal", mixed)
	}
	if got := fx.n(`SELECT count(*) FROM react_ops`); got != rows+2 {
		t.Fatalf("react_ops rows %d -> %d, want only c and d added", rows, got)
	}
	wantHeld(t, fx, "alice", 1, map[string]int64{"like": 2, "heart": 1})
}

// TestReplayOfClearAllAnswersSameSeq: a clear of everything writes one row per emoji; its resend finds the
// row that holds the op's id and answers its seq, the highest of the op's rows, without a second clear.
func TestReplayOfClearAllAnswersSameSeq(t *testing.T) {
	f, fx := reactSetup(t)
	apply(t, f, reactAlice, tap("a1", 1, "like"), tap("a2", 1, "heart"), tap("a3", 1, "like"))
	first := apply(t, f, reactAlice, clearTaps("c", 1))
	var maxClear int64
	if err := fx.p.pgx.QueryRow(context.Background(), `SELECT max(id) FROM react_ops WHERE user_id = 'alice' AND op = 'clear'`).Scan(&maxClear); err != nil {
		t.Fatal(err)
	}
	if first.Ops[0].Seq != maxClear || first.Signals[0].Seq != maxClear {
		t.Fatalf("clear answers seq %d, signal %d; want the highest row %d", first.Ops[0].Seq, first.Signals[0].Seq, maxClear)
	}
	apply(t, f, reactAlice2, tap("l", 1, "heart"))
	again := apply(t, f, reactAlice, clearTaps("c", 1))
	if again.Ops[0].Seq != first.Ops[0].Seq || len(again.Signals) != 0 || len(again.Rejected) != 0 {
		t.Fatalf("resend = %+v, want a replay of seq %d", again, first.Ops[0].Seq)
	}
	wantHeld(t, fx, "alice", 1, map[string]int64{"heart": 1})
}

// TestApplyBatchRejectedListed: an unknown key is listed in rejected, the other ops are applied, and a
// resend of the rejection answers the same code.
func TestApplyBatchRejectedListed(t *testing.T) {
	f, fx := reactSetup(t)
	res := apply(t, f, reactAlice, tap("x", 1, "nope"), tap("ok", 1, "like"))
	if len(res.Rejected) != 1 || res.Rejected[0] != (reaction.Rejected{ClientReactID: "x", Code: reaction.CodeUnknownReact}) {
		t.Fatalf("rejected = %+v", res.Rejected)
	}
	if len(res.Ops) != 2 || res.Ops[0] != (reaction.OpResult{ClientReactID: "x", Status: reaction.StatusRejected, Code: reaction.CodeUnknownReact, Outcome: reaction.OutcomeRejected}) ||
		res.Ops[1].Status != reaction.StatusOK || res.Ops[1].Seq != fx.seqOfRow("ok") {
		t.Fatalf("ops = %+v, want the rejection with no seq, then ok with its row's seq", res.Ops)
	}
	again := apply(t, f, reactAlice, tap("x", 1, "nope"))
	if len(again.Rejected) != 1 || again.Rejected[0].Code != reaction.CodeUnknownReact {
		t.Fatalf("resend = %+v, want the same rejection", again)
	}
	if fx.n(`SELECT count(*) FROM react_ops WHERE client_react_id = 'x' AND status = 'rejected' AND code = 'unknown_react'`) != 1 {
		t.Fatal("the rejected op is not one react_ops row with its code")
	}
}

// TestApplyBatchTwoDevicesSameUser (diagram "2 devices, same user"): alice holds a like; device A adds a
// heart and device B clears everything. Under her advisory lock they run one after the other: A then B
// leaves nothing (the clear takes the like AND the heart, two rows); B then A leaves one heart.
func TestApplyBatchTwoDevicesSameUser(t *testing.T) {
	for _, tc := range []struct {
		name      string
		aFirst    bool
		wantHeld  map[string]int64
		wantClear int
	}{
		{"add then clear", true, map[string]int64{}, 2},
		{"clear then add", false, map[string]int64{"heart": 1}, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, fx := reactSetup(t)
			apply(t, f, reactAlice, tap("l", 1, "like"))
			add, clr := tap("a", 1, "heart"), clearTaps("b", 1)
			if tc.aFirst {
				apply(t, f, reactAlice, add)
				apply(t, f, reactAlice2, clr)
			} else {
				apply(t, f, reactAlice2, clr)
				apply(t, f, reactAlice, add)
			}
			if got := fx.n(`SELECT count(*) FROM react_ops WHERE user_id = 'alice' AND op = 'clear' AND count > 0`); got != tc.wantClear {
				t.Fatalf("clear rows = %d, want %d", got, tc.wantClear)
			}
			wantHeld(t, fx, "alice", 1, tc.wantHeld)
		})
	}
}

// TestApplyBatchOverBudget: over budget and new ids: RATE_LIMITED with the wait, nothing written.
func TestApplyBatchOverBudget(t *testing.T) {
	f, fx := reactSetup(t)
	res := applyOver(t, f, reactAlice, 1500*time.Millisecond, tap("a", 1, "like"))
	if res.Status != appreaction.StatusRateLimited || res.RetryAfter != 1500*time.Millisecond || len(res.Ops) != 0 {
		t.Fatalf("result = %+v", res)
	}
	if fx.n(`SELECT count(*) FROM react_ops`) != 0 {
		t.Fatal("a rate limited batch wrote")
	}
}

// TestReactBatchOverBudgetReplayGetsAck (review focus): an applied batch whose ACK was lost is resent
// while the bucket is empty (over_budget_ms > 0): it gets its first answer, never RATE_LIMITED.
func TestReactBatchOverBudgetReplayGetsAck(t *testing.T) {
	f, _ := reactSetup(t)
	first := apply(t, f, reactAlice, tap("a", 1, "like"), tap("b", 2, "heart"))
	res := applyOver(t, f, reactAlice, 2*time.Second, tap("a", 1, "like"), tap("b", 2, "heart"))
	if res.Status != appreaction.StatusOK || len(res.Ops) != 2 || len(res.Signals) != 0 || !slices.Equal(seqs(res), seqs(first)) {
		t.Fatalf("resend over budget = %+v, want OK with both seqs %v", res, seqs(first))
	}
	// A batch with one new id is still limited.
	if got := applyOver(t, f, reactAlice, 2*time.Second, tap("a", 1, "like"), tap("c", 1, "heart")); got.Status != appreaction.StatusRateLimited {
		t.Fatalf("a batch with a new id over budget = %+v, want RATE_LIMITED", got)
	}
}

// TestApplyMessageOneTx: a failure before COMMIT leaves nothing of the message: no react_ops row (the ops
// are all in one transaction).
func TestApplyMessageOneTx(t *testing.T) {
	f, fx := reactSetup(t)
	boom := errors.New("injected failure before commit")
	f.beforeCommit = func(context.Context, pgx.Tx) error { return boom }
	logs := captureLog(t)
	_, err := f.ApplyMessage(context.Background(), reactAlice, reactConv, 1, []reaction.Item{tap("a", 1, "like"), tap("b", 1, "heart")})
	if !errors.Is(err, boom) {
		t.Fatalf("ApplyMessage err = %v, want the injected one", err)
	}
	for what, q := range map[string]string{"react_ops rows": `SELECT count(*) FROM react_ops`} {
		if got := fx.n(q); got != 0 {
			t.Errorf("%s after a failed message = %d, want 0", what, got)
		}
	}
	if strings.Contains(logs.String(), "react.logged") {
		t.Errorf("react.logged for rows that were rolled back:\n%s", logs.String())
	}
}

// TestApplyMessageLogsEachRow: react.logged is one line per row written, after the commit, with the seq.
func TestApplyMessageLogsEachRow(t *testing.T) {
	f, fx := reactSetup(t)
	logs := captureLog(t)
	apply(t, f, reactAlice, tap("a", 1, "like"), tap("b", 1, "heart"), clearTaps("c", 1))
	if got := strings.Count(logs.String(), "react.logged"); got != 4 { // two adds and a clear row per emoji
		t.Fatalf("react.logged lines = %d, want 4:\n%s", got, logs.String())
	}
	if !strings.Contains(logs.String(), fmt.Sprintf("seq=%d", fx.seqOfRow("a"))) || !strings.Contains(logs.String(), "op=clear") || !strings.Contains(logs.String(), "user_hash="+observability.UserHash("alice")) {
		t.Fatalf("react.logged lacks seq, op or user_hash:\n%s", logs.String())
	}
	if strings.Contains(logs.String(), "user=alice") {
		t.Fatalf("react.logged carries the user id:\n%s", logs.String())
	}
}

// TestApplyBatchSignalSeqIsHighestWritten: a signal carries the highest seq written to the message, also for a
// clear of everything (several rows).
func TestApplyBatchSignalSeqIsHighestWritten(t *testing.T) {
	f, fx := reactSetup(t)
	res := apply(t, f, reactAlice, tap("a", 1, "like"), tap("b", 1, "heart"), tap("c", 2, "like"), clearTaps("d", 1))
	if len(res.Signals) != 2 || res.Signals[0].Msg != 1 || res.Signals[1].Msg != 2 {
		t.Fatalf("signals = %+v, want message 1 then 2", res.Signals)
	}
	if res.Signals[0].Seq != res.Ops[3].Seq || res.Signals[1].Seq != res.Ops[2].Seq {
		t.Fatalf("signals = %+v, want the highest seqs %d and %d", res.Signals, res.Ops[3].Seq, res.Ops[2].Seq)
	}
	if got := fx.n(`SELECT count(*) FROM react_ops WHERE status = 'ok'`); got != 5 { // a, b, c and d's two rows
		t.Fatalf("react_ops ok rows = %d, want 5", got)
	}
}

// TestApplyBatchSignalEffectIsLastAdd: the signal carries the last applied add's effect.
func TestApplyBatchSignalEffectIsLastAdd(t *testing.T) {
	f, fx := reactSetup(t)
	big := reaction.Item{ClientReactID: "a", ServerID: 1, ReactKey: "like", Op: reaction.OpAdd, Effect: reaction.EffectBig}
	res := apply(t, f, reactAlice, big)
	// CommitMs is the core's clock after the commit (react observability): set, then every other field is exact.
	if len(res.Signals) == 1 && res.Signals[0].CommitMs == 0 {
		t.Fatalf("signal without commit_ms: %+v", res.Signals)
	}
	if len(res.Signals) == 1 {
		res.Signals[0].CommitMs = 0
	}
	if len(res.Signals) != 1 || res.Signals[0] != (chat.ReactSignalItem{Msg: 1, Seq: fx.seqOfRow("a"), By: "alice", Effect: "big"}) {
		t.Fatalf("signals = %+v", res.Signals)
	}
}

// TestReactSeenIDOtherContentIDReused: an id that already named other content is REJECTED id_reused,
// writes nothing, and is not stored.
func TestReactSeenIDOtherContentIDReused(t *testing.T) {
	f, fx := reactSetup(t)
	apply(t, f, reactAlice, tap("a", 1, "like"))
	for _, other := range []reaction.Item{tap("a", 1, "heart"), tap("a", 2, "like"), clearTaps("a", 1)} {
		got := apply(t, f, reactAlice, other)
		if len(got.Rejected) != 1 || got.Rejected[0].Code != reaction.CodeIDReused {
			t.Fatalf("id reused for %+v = %+v, want rejected id_reused", other, got)
		}
	}
	if fx.n(`SELECT count(*) FROM react_ops`) != 1 {
		t.Fatal("a reused id changed the stored op")
	}
}

// TestReactUnknownMessageRejected: a server_id that does not exist, and a recall row, are
// unknown_message with no seq.
func TestReactUnknownMessageRejected(t *testing.T) {
	f, fx := reactSetup(t)
	fx.Recall(reactConv, 2) // the recall is row 3
	for _, sid := range []int64{99, 3, 2} {
		got := apply(t, f, reactAlice, tap(fmt.Sprint("u-", sid), sid, "like"))
		if len(got.Rejected) != 1 || got.Rejected[0].Code != reaction.CodeUnknownMessage || len(got.Ops) != 1 || got.Ops[0].Seq != 0 || len(got.Signals) != 0 {
			t.Errorf("server_id %d = %+v, want rejected unknown_message, no seq and no signal", sid, got)
		}
	}
	if fx.n(`SELECT count(*) FROM react_ops WHERE status = 'ok'`) != 0 {
		t.Fatal("an ok row was written on a recalled or missing message")
	}
}

// TestReactNotMemberRejectsAll: a non-member's whole batch is forbidden, op by op, with no seq.
func TestReactNotMemberRejectsAll(t *testing.T) {
	f, fx := reactSetup(t)
	res := apply(t, f, reactDave, tap("d1", 1, "like"), tap("d2", 2, "heart"))
	if len(res.Rejected) != 2 || len(res.Ops) != 2 || len(res.Signals) != 0 {
		t.Fatalf("result = %+v, want 2 forbidden and nothing else", res)
	}
	for _, r := range res.Rejected {
		if r.Code != reaction.CodeForbidden {
			t.Errorf("rejected = %+v, want forbidden", r)
		}
	}
	if fx.n(`SELECT count(*) FROM react_ops WHERE status = 'ok'`) != 0 {
		t.Fatal("a non-member's batch changed state")
	}
}

// TestTapCapStillRejects: a member whose adds of one react since her last clear are at TapCap is REJECTED
// limit, and the rejected tap writes no ok row; another member's tap on the same message still counts.
// TapCap is 2^31-1, so the store's test hook (tapsBefore) stands in for that many earlier rows.
func TestTapCapStillRejects(t *testing.T) {
	f, fx := reactSetup(t)
	f.tapsBefore = reaction.TapCap - 1
	if ok := apply(t, f, reactAlice, tap("last", 1, "like")); len(ok.Rejected) != 0 {
		t.Fatalf("the TapCap-th tap = %+v, want ok", ok)
	}
	got := apply(t, f, reactAlice, tap("cap", 1, "like"))
	if len(got.Rejected) != 1 || got.Rejected[0].Code != reaction.CodeLimit {
		t.Fatalf("tap past the cap = %+v, want rejected limit", got)
	}
	if fx.n(`SELECT count(*) FROM react_ops WHERE user_id = 'alice' AND op = 'add' AND status = 'ok'`) != 1 {
		t.Fatal("a tap past the cap wrote an ok row")
	}
	f.tapsBefore = 0
	if ok := apply(t, f, reactBob, tap("b", 1, "like")); len(ok.Rejected) != 0 || ok.Ops[0].Seq <= 0 {
		t.Fatalf("bob's tap = %+v, want ok", ok)
	}
}

// TestReactConcurrentTwoMembers: two members tapping the same message at once both commit without waiting
// for each other: two rows, two different seqs, both above the first tap's.
func TestReactConcurrentTwoMembers(t *testing.T) {
	f, fx := reactSetup(t)
	first := apply(t, f, reactAlice, tap("a0", 1, "like"))
	svc := appreaction.NewService(appreaction.Deps{Store: f})
	var wg sync.WaitGroup
	got := make(chan int64, 2)
	start := make(chan struct{})
	for i, who := range []reaction.Actor{reactBob, reactCarol} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			res, err := svc.ApplyBatch(context.Background(), who, reactConv, []reaction.Item{tap(fmt.Sprint("c", i), 1, "heart")}, 0)
			if err != nil || len(res.Ops) != 1 {
				t.Errorf("%s: %+v, %v", who.User, res, err)
				return
			}
			got <- res.Ops[0].Seq
		}()
	}
	close(start)
	wg.Wait()
	close(got)
	var seqs []int64
	for s := range got {
		seqs = append(seqs, s)
	}
	slices.Sort(seqs)
	if len(seqs) != 2 || seqs[0] == seqs[1] || seqs[0] <= first.Ops[0].Seq {
		t.Fatalf("seqs = %v after %d; want two different, both newer", seqs, first.Ops[0].Seq)
	}
	if got := fx.n(`SELECT count(*) FROM react_ops WHERE conv_id = $1 AND server_id = 1 AND status = 'ok'`, reactConv); got != 3 {
		t.Fatalf("rows = %d, want 3", got)
	}
}

// TestApplyBatchReportsOutcomes (react observability): the store says what each op did: applied, noop for a
// clear with nothing to remove, replayed for a seen id, rejected (an unknown react, or an id reused for
// other content).
func TestApplyBatchReportsOutcomes(t *testing.T) {
	f, _ := reactSetup(t)
	apply(t, f, reactAlice, tap("a0", 2, "like"))

	outcomes := func(res appreaction.BatchResult) string {
		var out []string
		for _, o := range res.Ops {
			out = append(out, o.ClientReactID+":"+o.Outcome)
		}
		return strings.Join(out, ",")
	}
	res := apply(t, f, reactAlice, tap("a1", 1, "like"), clearKey("a2", 1, "wow"), tap("a3", 1, "no_such_react"))
	if got, want := outcomes(res), "a1:applied,a2:noop,a3:rejected"; got != want {
		t.Fatalf("outcomes = %s, want %s", got, want)
	}
	// A resend of a0 (message 2) next to one new op on message 1: a0 replays.
	res = apply(t, f, reactAlice, tap("a0", 2, "like"), tap("a4", 1, "like"))
	if got, want := outcomes(res), "a0:replayed,a4:applied"; got != want {
		t.Fatalf("outcomes = %s, want %s", got, want)
	}
	// An id reused for other content is refused, not replayed.
	res = apply(t, f, reactAlice, tap("a0", 2, "heart"))
	if got, want := outcomes(res), "a0:rejected"; got != want {
		t.Fatalf("outcomes = %s, want %s", got, want)
	}
}
