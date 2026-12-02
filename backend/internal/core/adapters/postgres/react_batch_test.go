package postgres

import (
	"context"
	"errors"
	"fmt"
	"slices"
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

func reactSetup(t *testing.T) (*Frames, pgFixture) {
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

func (f pgFixture) reactionRev(sid int64) int64 {
	f.t.Helper()
	var rev int64
	if err := f.p.pgx.QueryRow(context.Background(),
		`SELECT reaction_revision FROM messages WHERE conv_id = $1 AND server_id = $2`, reactConv, sid).Scan(&rev); err != nil {
		f.t.Fatal(err)
	}
	return rev
}

func wantState(t *testing.T, got reaction.MsgState, msg, rev int64, counts map[string]int, mine ...string) {
	t.Helper()
	if mine == nil {
		mine = []string{}
	}
	if got.Msg != msg || got.Rev != rev || fmt.Sprint(got.Counts) != fmt.Sprint(counts) || !slices.Equal(got.Mine, mine) {
		t.Fatalf("state = %+v, want msg %d rev %d counts %v mine %v", got, msg, rev, counts, mine)
	}
}

// TestApplyBatchAckCarriesCountsAndMine: alice adds like twice and bob adds heart on message 1; alice's
// batch [add heart] answers OK with the message at rev 4, the counts of everybody and her own emojis.
func TestApplyBatchAckCarriesCountsAndMine(t *testing.T) {
	f, _ := reactSetup(t)
	apply(t, f, reactAlice, tap("a1", 1, "like"), tap("a2", 1, "like"))
	apply(t, f, reactBob, tap("b1", 1, "heart"))
	res := apply(t, f, reactAlice, tap("a3", 1, "heart"))
	if res.Status != appreaction.StatusOK || len(res.Msgs) != 1 || len(res.Rejected) != 0 {
		t.Fatalf("result = %+v", res)
	}
	wantState(t, res.Msgs[0], 1, 4, map[string]int{"like": 2, "heart": 2}, "heart", "like")
	// Her own taps per emoji: like twice, heart once (bob's heart is not hers).
	if got := fmt.Sprint(res.Msgs[0].MineCounts); got != "map[heart:1 like:2]" {
		t.Fatalf("mine_counts = %s, want map[heart:1 like:2]", got)
	}
}

// TestApplyBatchOneResultPerMsg: 3 ops over 2 messages answer 2 states, in first-appearance order.
func TestApplyBatchOneResultPerMsg(t *testing.T) {
	f, _ := reactSetup(t)
	res := apply(t, f, reactAlice, tap("a", 2, "like"), tap("b", 1, "like"), tap("c", 2, "heart"))
	if len(res.Msgs) != 2 || res.Msgs[0].Msg != 2 || res.Msgs[1].Msg != 1 {
		t.Fatalf("msgs = %+v, want [2, 1]", res.Msgs)
	}
	wantState(t, res.Msgs[0], 2, 2, map[string]int{"like": 1, "heart": 1}, "heart", "like")
	wantState(t, res.Msgs[1], 1, 1, map[string]int{"like": 1}, "like")
	if len(res.Signals) != 2 {
		t.Fatalf("signals = %+v, want one per changed message", res.Signals)
	}
}

// TestApplyBatchEmptyClearRecordedNoSignal: a clear with none of mine is OK at the same rev, writes
// no message_reactions row and signals nothing, but its op IS recorded in react_ops (so a resend is a
// replay); same for a clear of an emoji I do not have.
func TestApplyBatchEmptyClearRecordedNoSignal(t *testing.T) {
	f, fx := reactSetup(t)
	apply(t, f, reactBob, tap("b", 1, "like")) // rev 1, bob's
	for _, it := range []reaction.Item{clearTaps("c1", 1), clearKey("c2", 1, "heart")} {
		res := apply(t, f, reactAlice, it)
		if res.Status != appreaction.StatusOK || len(res.Rejected) != 0 || len(res.Signals) != 0 || len(res.Msgs) != 1 {
			t.Fatalf("empty clear %+v = %+v", it, res)
		}
		wantState(t, res.Msgs[0], 1, 1, map[string]int{"like": 1})
	}
	if got := fx.n(`SELECT count(*) FROM react_ops WHERE user_id = 'alice' AND status = 'ok' AND rev = 0`); got != 2 {
		t.Fatalf("react_ops rows of alice = %d, want 2 (both empty clears recorded)", got)
	}
	if got := fx.n(`SELECT count(*) FROM message_reactions WHERE user_id = 'alice'`); got != 0 {
		t.Fatalf("message_reactions rows of alice = %d, want 0", got)
	}
	if fx.reactionRev(1) != 1 {
		t.Fatalf("rev moved to %d", fx.reactionRev(1))
	}
}

// TestApplyBatchEmptyClearResendIsReplay: alice's phone clears an emoji it does not have; her laptop
// then adds that emoji; a lost-ACK resend of the phone's clear is a replay (current state) and must not
// clear what the laptop added.
func TestApplyBatchEmptyClearResendIsReplay(t *testing.T) {
	f, _ := reactSetup(t)
	first := apply(t, f, reactAlice, clearKey("c", 1, "like"))
	wantState(t, first.Msgs[0], 1, 0, map[string]int{})
	apply(t, f, reactAlice2, tap("l", 1, "like"))
	again := apply(t, f, reactAlice, clearKey("c", 1, "like"))
	if again.Status != appreaction.StatusOK || len(again.Rejected) != 0 || len(again.Signals) != 0 {
		t.Fatalf("resend = %+v", again)
	}
	wantState(t, again.Msgs[0], 1, 1, map[string]int{"like": 1}, "like")
}

// TestApplyBatchClearOneEmoji: clear + emoji removes that emoji only, clear without removes all of mine.
func TestApplyBatchClearOneEmoji(t *testing.T) {
	f, _ := reactSetup(t)
	apply(t, f, reactAlice, tap("a1", 1, "like"), tap("a2", 1, "heart"), tap("a3", 1, "like"))
	res := apply(t, f, reactAlice, clearKey("c1", 1, "like"))
	wantState(t, res.Msgs[0], 1, 4, map[string]int{"heart": 1}, "heart")
	res = apply(t, f, reactAlice, clearTaps("c2", 1))
	wantState(t, res.Msgs[0], 1, 5, map[string]int{})
}

// TestApplyBatchNoUserUpdatesNoOutbox: reactions are off the pts log and the outbox.
func TestApplyBatchNoUserUpdatesNoOutbox(t *testing.T) {
	f, fx := reactSetup(t)
	fx.Delivered(reactConv) // the setup messages' own outbox rows
	before := fx.n(`SELECT count(*) FROM user_updates`)
	res := apply(t, f, reactAlice, tap("a", 1, "like"))
	if res.Msgs[0].Rev != 1 {
		t.Fatalf("result = %+v", res)
	}
	if got := fx.n(`SELECT count(*) FROM user_updates`); got != before {
		t.Fatalf("user_updates rows %d -> %d, a react wrote to the log", before, got)
	}
	if got := fx.n(`SELECT count(*) FROM outbox WHERE conv_id = $1`, reactConv); got != 0 {
		t.Fatalf("outbox rows = %d, want 0", got)
	}
}

// TestApplyBatchResendGetsCurrentState (P4): the same batch twice answers the same rev and counts, and
// signals once. A resend after another member moved the message gets the message's CURRENT state.
func TestApplyBatchResendGetsCurrentState(t *testing.T) {
	f, fx := reactSetup(t)
	first := apply(t, f, reactAlice, tap("a", 1, "like"))
	again := apply(t, f, reactAlice, tap("a", 1, "like"))
	if again.Status != appreaction.StatusOK || len(again.Signals) != 0 || len(again.Rejected) != 0 {
		t.Fatalf("resend = %+v", again)
	}
	wantState(t, again.Msgs[0], 1, first.Msgs[0].Rev, first.Msgs[0].Counts, "like")
	apply(t, f, reactBob, tap("b", 1, "like"))
	late := apply(t, f, reactAlice, tap("a", 1, "like"))
	wantState(t, late.Msgs[0], 1, 2, map[string]int{"like": 2}, "like")
	if got := fx.n(`SELECT count FROM message_reactions WHERE user_id = 'alice' AND react_key = 'like'`); got != 1 {
		t.Fatalf("alice's count after resends = %d, want 1 (no second +1)", got)
	}
	if fx.n(`SELECT count(*) FROM react_ops`) != 2 {
		t.Fatal("a resend wrote a react_ops row")
	}
}

// TestApplyBatchRejectedListed: an unknown key is listed in rejected, the other ops are applied, and a
// resend of the rejection answers the same code.
func TestApplyBatchRejectedListed(t *testing.T) {
	f, fx := reactSetup(t)
	res := apply(t, f, reactAlice, tap("x", 1, "nope"), tap("ok", 1, "like"))
	if len(res.Rejected) != 1 || res.Rejected[0] != (reaction.Rejected{ClientReactID: "x", Code: reaction.CodeUnknownReact}) {
		t.Fatalf("rejected = %+v", res.Rejected)
	}
	wantState(t, res.Msgs[0], 1, 1, map[string]int{"like": 1}, "like")
	again := apply(t, f, reactAlice, tap("x", 1, "nope"))
	if len(again.Rejected) != 1 || again.Rejected[0].Code != reaction.CodeUnknownReact {
		t.Fatalf("resend = %+v, want the same rejection", again)
	}
	if fx.n(`SELECT count(*) FROM react_ops WHERE client_react_id = 'x' AND status = 'rejected' AND code = 'unknown_react' AND rev IS NULL`) != 1 {
		t.Fatal("the rejected op is not one react_ops row with its code")
	}
}

// TestApplyBatchTwoDevicesSameUser (diagram "2 devices, same user"): M is at rev 5; device A adds a
// heart and device B clears. Under the row lock they run one after the other: A then B leaves none, B
// then A leaves one heart. Revs 6 and 7 either way.
func TestApplyBatchTwoDevicesSameUser(t *testing.T) {
	for _, tc := range []struct {
		name      string
		aFirst    bool
		wantMine  []string
		wantCount map[string]int
	}{
		{"add then clear", true, nil, map[string]int{}},
		{"clear then add", false, []string{"heart"}, map[string]int{"heart": 1}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, fx := reactSetup(t)
			fx.exec(`UPDATE messages SET reaction_revision = 5 WHERE conv_id = $1 AND server_id = 1`, reactConv)
			// alice already holds a heart from before when B clears it first; to make "clear" a real
			// change in both orders she holds a like that the clear removes.
			fx.exec(`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count)
			         SELECT $1, 1, 'alice', react_key, react_id, 1 FROM reacts WHERE react_key = 'like' AND status = 'published'`, reactConv)
			add, clr := tap("a", 1, "heart"), clearTaps("b", 1)
			var revs []int64
			run := func(a reaction.Actor, it reaction.Item) reaction.MsgState {
				res := apply(t, f, a, it)
				revs = append(revs, res.Msgs[0].Rev)
				return res.Msgs[0]
			}
			var last reaction.MsgState
			if tc.aFirst {
				run(reactAlice, add)
				last = run(reactAlice2, clr)
			} else {
				run(reactAlice2, clr)
				last = run(reactAlice, add)
			}
			if !slices.Equal(revs, []int64{6, 7}) {
				t.Fatalf("revs = %v, want [6 7]", revs)
			}
			wantState(t, last, 1, 7, tc.wantCount, tc.wantMine...)
		})
	}
}

// TestApplyBatchOverBudget: over budget and new ids: RATE_LIMITED with the wait, nothing written.
func TestApplyBatchOverBudget(t *testing.T) {
	f, fx := reactSetup(t)
	res := applyOver(t, f, reactAlice, 1500*time.Millisecond, tap("a", 1, "like"))
	if res.Status != appreaction.StatusRateLimited || res.RetryAfter != 1500*time.Millisecond || len(res.Msgs) != 0 {
		t.Fatalf("result = %+v", res)
	}
	if fx.n(`SELECT count(*) FROM react_ops`) != 0 || fx.n(`SELECT count(*) FROM message_reactions`) != 0 || fx.reactionRev(1) != 0 {
		t.Fatal("a rate limited batch wrote")
	}
}

// TestReactBatchOverBudgetReplayGetsAck (review focus): an applied batch whose ACK was lost is resent
// while the bucket is empty (over_budget_ms > 0): it gets its first answer, never RATE_LIMITED.
func TestReactBatchOverBudgetReplayGetsAck(t *testing.T) {
	f, _ := reactSetup(t)
	apply(t, f, reactAlice, tap("a", 1, "like"), tap("b", 2, "heart"))
	res := applyOver(t, f, reactAlice, 2*time.Second, tap("a", 1, "like"), tap("b", 2, "heart"))
	if res.Status != appreaction.StatusOK || len(res.Msgs) != 2 || len(res.Signals) != 0 {
		t.Fatalf("resend over budget = %+v, want OK with both states", res)
	}
	wantState(t, res.Msgs[0], 1, 1, map[string]int{"like": 1}, "like")
	wantState(t, res.Msgs[1], 2, 1, map[string]int{"heart": 1}, "heart")
	// A batch with one new id is still limited.
	if got := applyOver(t, f, reactAlice, 2*time.Second, tap("a", 1, "like"), tap("c", 1, "heart")); got.Status != appreaction.StatusRateLimited {
		t.Fatalf("a batch with a new id over budget = %+v, want RATE_LIMITED", got)
	}
}

// TestApplyMessageOneTx: a failure before COMMIT leaves nothing of the message: no count, no revision,
// no react_ops row.
func TestApplyMessageOneTx(t *testing.T) {
	f, fx := reactSetup(t)
	boom := errors.New("injected failure before commit")
	f.beforeCommit = func(context.Context, pgx.Tx) error { return boom }
	_, err := f.ApplyMessage(context.Background(), reactAlice, reactConv, 1, []reaction.Item{tap("a", 1, "like"), tap("b", 1, "heart")})
	if !errors.Is(err, boom) {
		t.Fatalf("ApplyMessage err = %v, want the injected one", err)
	}
	for what, q := range map[string]string{
		"react_ops rows":           `SELECT count(*) FROM react_ops`,
		"message_reactions rows":   `SELECT count(*) FROM message_reactions`,
		"messages with a revision": `SELECT count(*) FROM messages WHERE reaction_revision <> 0`,
	} {
		if got := fx.n(q); got != 0 {
			t.Errorf("%s after a failed message = %d, want 0", what, got)
		}
	}
}

// TestApplyBatchRevPlusOnePerChange: the revision moves by one per real change, per message.
func TestApplyBatchRevPlusOnePerChange(t *testing.T) {
	f, fx := reactSetup(t)
	res := apply(t, f, reactAlice, tap("a", 1, "like"), tap("b", 1, "heart"), tap("c", 2, "like"), clearTaps("d", 1))
	wantState(t, res.Msgs[0], 1, 3, map[string]int{})
	wantState(t, res.Msgs[1], 2, 1, map[string]int{"like": 1}, "like")
	if fx.reactionRev(1) != 3 || fx.reactionRev(2) != 1 {
		t.Fatalf("revisions = %d, %d; want 3, 1", fx.reactionRev(1), fx.reactionRev(2))
	}
	if got := fx.n(`SELECT count(*) FROM react_ops WHERE status = 'ok'`); got != 4 {
		t.Fatalf("react_ops ok rows = %d, want 4", got)
	}
	if res.Signals[0].Rev != 3 || res.Signals[1].Rev != 1 {
		t.Fatalf("signals = %+v, want the final revs", res.Signals)
	}
}

// TestApplyBatchSignalEffectIsLastAdd: the signal carries the last applied add's effect.
func TestApplyBatchSignalEffectIsLastAdd(t *testing.T) {
	f, _ := reactSetup(t)
	big := reaction.Item{ClientReactID: "a", ServerID: 1, ReactKey: "like", Op: reaction.OpAdd, Effect: reaction.EffectBig}
	res := apply(t, f, reactAlice, big)
	// CommitMs is the core's clock after the commit (react observability): set, then every other field is exact.
	if len(res.Signals) == 1 && res.Signals[0].CommitMs == 0 {
		t.Fatalf("signal without commit_ms: %+v", res.Signals)
	}
	if len(res.Signals) == 1 {
		res.Signals[0].CommitMs = 0
	}
	if len(res.Signals) != 1 || res.Signals[0] != (chat.ReactSignalItem{Msg: 1, Rev: 1, By: "alice", Effect: "big"}) {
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
	if fx.n(`SELECT count(*) FROM react_ops`) != 1 || fx.n(`SELECT count(*) FROM message_reactions`) != 1 || fx.reactionRev(1) != 1 || fx.reactionRev(2) != 0 {
		t.Fatal("a reused id changed the stored op or the counts")
	}
}

// TestReactUnknownMessageRejected: a server_id that does not exist, and a recall row, are
// unknown_message with no state for the message.
func TestReactUnknownMessageRejected(t *testing.T) {
	f, fx := reactSetup(t)
	fx.Recall(reactConv, 2) // the recall is row 3
	for _, sid := range []int64{99, 3, 2} {
		got := apply(t, f, reactAlice, tap(fmt.Sprint("u-", sid), sid, "like"))
		if len(got.Rejected) != 1 || got.Rejected[0].Code != reaction.CodeUnknownMessage || len(got.Msgs) != 0 {
			t.Errorf("server_id %d = %+v, want rejected unknown_message and no state", sid, got)
		}
	}
	if fx.n(`SELECT count(*) FROM message_reactions`) != 0 {
		t.Fatal("a react row was written on a recalled or missing message")
	}
}

// TestReactNotMemberRejectsAll: a non-member's whole batch is forbidden, op by op, with no state.
func TestReactNotMemberRejectsAll(t *testing.T) {
	f, fx := reactSetup(t)
	res := apply(t, f, reactDave, tap("d1", 1, "like"), tap("d2", 2, "heart"))
	if len(res.Rejected) != 2 || len(res.Msgs) != 0 || len(res.Signals) != 0 {
		t.Fatalf("result = %+v, want 2 forbidden and nothing else", res)
	}
	for _, r := range res.Rejected {
		if r.Code != reaction.CodeForbidden {
			t.Errorf("rejected = %+v, want forbidden", r)
		}
	}
	if fx.n(`SELECT count(*) FROM message_reactions`) != 0 || fx.reactionRev(1) != 0 {
		t.Fatal("a non-member's batch changed state")
	}
}

// TestReactTapCapRejectedLimit: a member whose count is at the cap is REJECTED limit; another member's
// tap on the same message still counts.
func TestReactTapCapRejectedLimit(t *testing.T) {
	f, fx := reactSetup(t)
	fx.exec(`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count)
	         VALUES ($1, 1, 'alice', 'like', '00000000-0000-7000-8000-000000000001', $2)`, reactConv, reaction.TapCap)
	got := apply(t, f, reactAlice, tap("cap", 1, "like"))
	if len(got.Rejected) != 1 || got.Rejected[0].Code != reaction.CodeLimit {
		t.Fatalf("tap at the cap = %+v, want rejected limit", got)
	}
	if fx.n(`SELECT count FROM message_reactions WHERE user_id = 'alice'`) != reaction.TapCap {
		t.Fatal("the count moved past the cap")
	}
	if ok := apply(t, f, reactBob, tap("b", 1, "like")); len(ok.Rejected) != 0 || ok.Msgs[0].Rev != 1 {
		t.Fatalf("bob's tap = %+v, want ok", ok)
	}
}

// TestReactConcurrentTwoMembers: two members tapping the same message at once both commit, one after
// the other under the message row's lock, so their revs are n+1 and n+2.
func TestReactConcurrentTwoMembers(t *testing.T) {
	f, fx := reactSetup(t)
	apply(t, f, reactAlice, tap("a0", 1, "like")) // n = 1
	svc := appreaction.NewService(appreaction.Deps{Store: f})
	var wg sync.WaitGroup
	revs := make(chan int64, 2)
	start := make(chan struct{})
	for i, who := range []reaction.Actor{reactBob, reactCarol} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			res, err := svc.ApplyBatch(context.Background(), who, reactConv, []reaction.Item{tap(fmt.Sprint("c", i), 1, "heart")}, 0)
			if err != nil || len(res.Msgs) != 1 {
				t.Errorf("%s: %+v, %v", who.User, res, err)
				return
			}
			revs <- res.Msgs[0].Rev
		}()
	}
	close(start)
	wg.Wait()
	close(revs)
	var got []int64
	for r := range revs {
		got = append(got, r)
	}
	slices.Sort(got)
	if !slices.Equal(got, []int64{2, 3}) || fx.reactionRev(1) != 3 {
		t.Fatalf("revs = %v, message at %d; want [2 3] and 3", got, fx.reactionRev(1))
	}
}
