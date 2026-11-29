package postgres

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/jackc/pgx/v5"
)

// The members of the REACT batch tests: alice, bob and carol are in conv reactConv, which holds
// messages 1 and 2 (sent by alice's phone). dave is nobody's member.
const reactConv = 91

var (
	reactAlice = reaction.Actor{User: "alice", Device: "phone"}
	reactBob   = reaction.Actor{User: "bob", Device: "laptop"}
	reactCarol = reaction.Actor{User: "carol", Device: "pc"}
	reactDave  = reaction.Actor{User: "dave", Device: "pc"}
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

// apply runs one batch and fails the test on an error that is not a rejection.
func apply(t *testing.T, f *Frames, a reaction.Actor, items ...reaction.Item) []reaction.ItemResult {
	t.Helper()
	res, err := f.ApplyBatch(context.Background(), a, reactConv, items)
	if err != nil {
		t.Fatalf("ApplyBatch(%s %+v): %v", a.User, items, err)
	}
	if len(res) != len(items) {
		t.Fatalf("ApplyBatch returned %d results for %d items", len(res), len(items))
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

// TestReactBatchOneTx: a failure before COMMIT leaves nothing of the batch: no count, no
// revision, no react_ops row, no outbox row, no update in any member's log.
func TestReactBatchOneTx(t *testing.T) {
	f, fx := reactSetup(t)
	boom := errors.New("injected failure before commit")
	f.beforeCommit = func(context.Context, pgx.Tx) error { return boom }
	_, err := f.ApplyBatch(context.Background(), reactAlice, reactConv, []reaction.Item{tap("a", 1, "like"), tap("b", 2, "heart")})
	if !errors.Is(err, boom) {
		t.Fatalf("ApplyBatch err = %v, want the injected one", err)
	}
	for what, q := range map[string]string{
		"react_ops rows":           `SELECT count(*) FROM react_ops`,
		"message_reactions rows":   `SELECT count(*) FROM message_reactions`,
		"react outbox rows":        `SELECT count(*) FROM outbox WHERE kind = 'react'`,
		"react updates":            `SELECT count(*) FROM user_updates WHERE kind = 'react'`,
		"messages with a revision": `SELECT count(*) FROM messages WHERE reaction_revision <> 0`,
	} {
		if got := fx.n(q); got != 0 {
			t.Errorf("%s after a failed batch = %d, want 0", what, got)
		}
	}
}

// TestReactBatchRevPlusOnePerItem: the revision moves by one per applied tap, in batch order and
// per message; each item's result carries the message's FULL set at its rev, and each member gets
// one `react` update per applied item with pts_count 1 and the item's rev.
func TestReactBatchRevPlusOnePerItem(t *testing.T) {
	f, fx := reactSetup(t)
	res := apply(t, f, reactAlice, tap("a", 1, "like"), tap("b", 1, "heart"), tap("c", 2, "like"), clearTaps("d", 1))
	wantRev := []int64{1, 2, 1, 3}
	wantCount := []int64{1, 1, 1, 0}
	wantSet := [][]chat.Reaction{
		{{User: "alice", ReactKey: "like", Count: 1}},
		{{User: "alice", ReactKey: "heart", Count: 1}, {User: "alice", ReactKey: "like", Count: 1}},
		{{User: "alice", ReactKey: "like", Count: 1}},
		nil,
	}
	for i, r := range res {
		if r.Status != reaction.StatusOK || r.Rev != wantRev[i] || r.Count != wantCount[i] || r.Replay || fmt.Sprint(r.Set) != fmt.Sprint(wantSet[i]) {
			t.Errorf("item %d = %+v, want ok rev %d count %d set %v", i, r, wantRev[i], wantCount[i], wantSet[i])
		}
	}
	if fx.reactionRev(1) != 3 || fx.reactionRev(2) != 1 {
		t.Fatalf("revisions = %d, %d; want 3, 1", fx.reactionRev(1), fx.reactionRev(2))
	}
	if got := fx.n(`SELECT count(*) FROM react_ops WHERE status = 'ok'`); got != 4 {
		t.Fatalf("react_ops ok rows = %d, want 4", got)
	}
	if got := fx.n(`SELECT count(*) FROM outbox WHERE kind = 'react'`); got != 4 {
		t.Fatalf("react outbox rows = %d, want 4", got)
	}
	// 4 items x 3 members, every one pts_count 1; alice's pts go up by one per item in batch order.
	if got := fx.n(`SELECT count(*) FROM user_updates WHERE kind = 'react' AND pts_count = 1 AND rev IS NOT NULL`); got != 12 {
		t.Fatalf("react update rows = %d, want 12", got)
	}
	for i := 1; i < len(res); i++ {
		if res[i].Pts["alice"].Pts != res[i-1].Pts["alice"].Pts+1 {
			t.Errorf("alice's pts at item %d = %d after %d, want +1", i, res[i].Pts["alice"].Pts, res[i-1].Pts["alice"].Pts)
		}
	}
}

// TestReactSeenIDReturnsOriginalRevAndPts: a resend of an applied id (its ACK was lost) is answered
// ok with the ORIGINAL rev and pts, even after the message moved on, and writes and counts nothing.
func TestReactSeenIDReturnsOriginalRevAndPts(t *testing.T) {
	f, fx := reactSetup(t)
	first := apply(t, f, reactAlice, tap("a", 1, "like"))[0]
	apply(t, f, reactBob, tap("b", 1, "like")) // the message is at rev 2 now
	again := apply(t, f, reactAlice, tap("a", 1, "like"))[0]
	if again.Status != reaction.StatusOK || !again.Replay || again.Rev != first.Rev || again.Rev != 1 ||
		again.Pts["alice"] != first.Pts["alice"] || again.Pts["alice"].Pts == 0 {
		t.Fatalf("resend = %+v, want ok, replay, rev %d at alice's pts %+v", again, first.Rev, first.Pts["alice"])
	}
	if got := fx.n(`SELECT count FROM message_reactions WHERE user_id = 'alice' AND react_key = 'like'`); got != 1 {
		t.Fatalf("alice's count after a resend = %d, want 1 (no second +1)", got)
	}
	if fx.reactionRev(1) != 2 || fx.n(`SELECT count(*) FROM react_ops`) != 2 || fx.n(`SELECT count(*) FROM user_updates WHERE kind = 'react'`) != 6 {
		t.Fatal("a resend wrote a revision, a react_ops row or an update")
	}
}

// TestReactSeenIDOtherContentIDReused: an id that already named other content is REJECTED
// id_reused, writes nothing, and is not stored (the first tap's row stays as it was).
func TestReactSeenIDOtherContentIDReused(t *testing.T) {
	f, fx := reactSetup(t)
	apply(t, f, reactAlice, tap("a", 1, "like"))
	for _, other := range []reaction.Item{tap("a", 1, "heart"), tap("a", 2, "like"), clearTaps("a", 1)} {
		got := apply(t, f, reactAlice, other)[0]
		if got.Status != reaction.StatusRejected || got.Code != reaction.CodeIDReused || got.Replay {
			t.Fatalf("id reused for %+v = %+v, want rejected id_reused", other, got)
		}
	}
	if fx.n(`SELECT count(*) FROM react_ops`) != 1 || fx.n(`SELECT count(*) FROM react_ops WHERE react_key = 'like' AND op = 'add' AND server_id = 1 AND status = 'ok'`) != 1 ||
		fx.n(`SELECT count(*) FROM message_reactions`) != 1 || fx.reactionRev(1) != 1 || fx.reactionRev(2) != 0 {
		t.Fatal("a reused id changed the stored tap or the counts")
	}
}

// TestReactRejectedRecordedNoRevNoUpdate: a refused tap is a react_ops row with its code and no
// rev, and changes no count and writes no update or outbox row.
func TestReactRejectedRecordedNoRevNoUpdate(t *testing.T) {
	f, fx := reactSetup(t)
	got := apply(t, f, reactAlice, tap("x", 99, "like"))[0]
	if got.Status != reaction.StatusRejected || got.Code != reaction.CodeUnknownMessage || got.Rev != 0 || len(got.Pts) != 0 {
		t.Fatalf("result = %+v, want rejected unknown_message, no rev, no pts", got)
	}
	if fx.n(`SELECT count(*) FROM react_ops WHERE client_react_id = 'x' AND status = 'rejected' AND code = 'unknown_message' AND rev IS NULL`) != 1 {
		t.Fatal("the rejected tap is not a react_ops row with its code")
	}
	if fx.n(`SELECT count(*) FROM message_reactions`) != 0 || fx.n(`SELECT count(*) FROM user_updates WHERE kind = 'react'`) != 0 ||
		fx.n(`SELECT count(*) FROM outbox WHERE kind = 'react'`) != 0 {
		t.Fatal("a rejected tap wrote a count, an update or an outbox row")
	}
}

// TestReactSeenRejectedSameAnswer: a resend of a rejected id gets the same rejection, from the row.
func TestReactSeenRejectedSameAnswer(t *testing.T) {
	f, fx := reactSetup(t)
	apply(t, f, reactAlice, tap("x", 99, "like"))
	again := apply(t, f, reactAlice, tap("x", 99, "like"))[0]
	if again.Status != reaction.StatusRejected || again.Code != reaction.CodeUnknownMessage || !again.Replay {
		t.Fatalf("resend = %+v, want the same rejection as a replay", again)
	}
	if fx.n(`SELECT count(*) FROM react_ops`) != 1 {
		t.Fatal("a resend of a rejected id wrote another row")
	}
}

// TestReactUnknownMessageRejected: a server_id that does not exist, and the server_id of a recall
// row (not something anybody can react to), are unknown_message.
func TestReactUnknownMessageRejected(t *testing.T) {
	f, fx := reactSetup(t)
	fx.Recall(reactConv, 2) // the recall is row 3
	for _, sid := range []int64{99, 3} {
		got := apply(t, f, reactAlice, tap(fmt.Sprint("u-", sid), sid, "like"))[0]
		if got.Status != reaction.StatusRejected || got.Code != reaction.CodeUnknownMessage {
			t.Errorf("server_id %d = %+v, want rejected unknown_message", sid, got)
		}
	}
}

// TestReactRecalledRejected: a message recalled before the tap is unknown_message, and no react
// row appears on it.
func TestReactRecalledRejected(t *testing.T) {
	f, fx := reactSetup(t)
	fx.Recall(reactConv, 1)
	got := apply(t, f, reactBob, tap("r", 1, "like"))[0]
	if got.Status != reaction.StatusRejected || got.Code != reaction.CodeUnknownMessage {
		t.Fatalf("tap on a recalled message = %+v, want rejected unknown_message", got)
	}
	if fx.n(`SELECT count(*) FROM message_reactions`) != 0 {
		t.Fatal("a react row was written on a recalled message")
	}
}

// TestReactNotMemberRejectsAll: a non-member's whole batch is forbidden, item by item, and writes
// no count and no update.
func TestReactNotMemberRejectsAll(t *testing.T) {
	f, fx := reactSetup(t)
	res := apply(t, f, reactDave, tap("d1", 1, "like"), tap("d2", 2, "heart"))
	for i, r := range res {
		if r.Status != reaction.StatusRejected || r.Code != reaction.CodeForbidden {
			t.Errorf("item %d = %+v, want rejected forbidden", i, r)
		}
	}
	if fx.n(`SELECT count(*) FROM message_reactions`) != 0 || fx.n(`SELECT count(*) FROM user_updates WHERE kind = 'react'`) != 0 ||
		fx.reactionRev(1) != 0 {
		t.Fatal("a non-member's batch changed state")
	}
}

// TestReactTapCapRejectedLimit: a member whose count of a react is at the cap is REJECTED limit;
// another member's tap on the same message still counts.
func TestReactTapCapRejectedLimit(t *testing.T) {
	f, fx := reactSetup(t)
	fx.exec(`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count)
	         VALUES ($1, 1, 'alice', 'like', '00000000-0000-7000-8000-000000000001', $2)`, reactConv, reaction.TapCap)
	got := apply(t, f, reactAlice, tap("cap", 1, "like"))[0]
	if got.Status != reaction.StatusRejected || got.Code != reaction.CodeLimit {
		t.Fatalf("tap at the cap = %+v, want rejected limit", got)
	}
	if fx.n(`SELECT count FROM message_reactions WHERE user_id = 'alice'`) != reaction.TapCap {
		t.Fatal("the count moved past the cap")
	}
	if ok := apply(t, f, reactBob, tap("b", 1, "like"))[0]; ok.Status != reaction.StatusOK || ok.Count != 1 {
		t.Fatalf("bob's tap = %+v, want ok count 1", ok)
	}
}

// TestReactUpdateEveryMemberWithRev: an applied tap writes one `react` update per member, the tapper
// included, each at that member's own next pts and the item's rev, and an outbox row keyed by rev.
func TestReactUpdateEveryMemberWithRev(t *testing.T) {
	f, fx := reactSetup(t)
	r := apply(t, f, reactAlice, tap("a", 1, "like"))[0]
	rows, err := f.p.pgx.Query(context.Background(),
		`SELECT user_id, pts, pts_count, server_id, rev FROM user_updates WHERE kind = 'react' AND conv_id = $1 ORDER BY user_id`, reactConv)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var users []string
	for rows.Next() {
		var u string
		var pts, count, sid, rev int64
		if err := rows.Scan(&u, &pts, &count, &sid, &rev); err != nil {
			t.Fatal(err)
		}
		if count != 1 || sid != 1 || rev != 1 || r.Pts[u] != (chat.UserPts{Pts: pts, PtsCount: 1}) {
			t.Errorf("%s update = pts %d count %d server_id %d rev %d, result says %+v", u, pts, count, sid, rev, r.Pts[u])
		}
		users = append(users, u)
	}
	if !slices.Equal(users, []string{"alice", "bob", "carol"}) {
		t.Fatalf("react updates went to %v, want alice, bob, carol", users)
	}
	if fx.n(`SELECT count(*) FROM outbox WHERE conv_id = $1 AND server_id = 1 AND kind = 'react' AND rev = 1`, reactConv) != 1 {
		t.Fatal("no outbox row (conv, 1, react, rev 1)")
	}
}

// TestReactConcurrentTwoMembers: two members tapping the same message at once both commit, one
// after the other under the message row's lock, so their revs are n+1 and n+2, and their update
// rows follow rev order in every member's log.
func TestReactConcurrentTwoMembers(t *testing.T) {
	f, fx := reactSetup(t)
	apply(t, f, reactAlice, tap("a0", 1, "like")) // n = 1
	var wg sync.WaitGroup
	revs := make(chan int64, 2)
	start := make(chan struct{})
	for i, who := range []reaction.Actor{reactBob, reactCarol} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			res, err := f.ApplyBatch(context.Background(), who, reactConv, []reaction.Item{tap(fmt.Sprint("c", i), 1, "heart")})
			if err != nil || res[0].Status != reaction.StatusOK {
				t.Errorf("%s: %+v, %v", who.User, res, err)
				return
			}
			revs <- res[0].Rev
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
	rows, err := f.p.pgx.Query(context.Background(),
		`SELECT rev FROM user_updates WHERE user_id = 'alice' AND kind = 'react' ORDER BY pts`)
	if err != nil {
		t.Fatal(err)
	}
	order, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil || !slices.Equal(order, []int64{1, 2, 3}) {
		t.Fatalf("alice's react updates by pts have revs %v (%v), want 1 2 3", order, err)
	}
}
