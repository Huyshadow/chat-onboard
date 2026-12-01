package postgres

import (
	"context"
	"errors"
	"testing"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/jackc/pgx/v5"
)

// pts reads user's current pts (0 when the user has no log yet).
func (f pgFixture) pts(user string) int64 {
	f.t.Helper()
	return int64(f.n(`SELECT COALESCE((SELECT pts FROM user_pts WHERE user_id = $1), 0)`, user))
}

// TestReactReadWritesMyLogOnly (v1/5, spec §6.5, §8 item 11): REACT_READ stores nothing but the
// update. Each item is one `react_read` row in MY log (my pts, pts_count 1, the message's server_id
// and the rev I have seen); no other member's log gets a row or a pts; no reaction row, revision,
// read cursor, react_ops or outbox row moves. An item on a conversation I am not a member of, or on
// a message that does not exist, is dropped without a row (pts 0 in the answer) and does not fail
// the others.
func TestReactReadWritesMyLogOnly(t *testing.T) {
	f, fx := reactSetup(t)                                                                      // alice, bob, carol in reactConv; messages 1 and 2
	apply(t, f, reactBob, tap("b-1", 1, "like"), tap("b-2", 1, "like"), tap("b-3", 2, "heart")) // message 1 at rev 2, message 2 at rev 1
	fx.AddMember(92, "dave")                                                                    // dave's own chat; alice is not in it
	fx.AddMessage(92, 1)

	before := map[string]int64{"alice": fx.pts("alice"), "bob": fx.pts("bob"), "carol": fx.pts("carol"), "dave": fx.pts("dave")}
	counts := func() [5]int {
		return [5]int{fx.n(`SELECT count(*) FROM message_reactions`), int(fx.reactionRev(1)), fx.n(`SELECT count(*) FROM react_ops`),
			fx.n(`SELECT COALESCE(sum(read_id), 0)::int FROM conv_members`), fx.n(`SELECT count(*) FROM outbox`)}
	}
	state := counts()

	res, err := f.AppendReactReads(context.Background(), "alice", []reaction.ReadItem{
		{ConvID: reactConv, ServerID: 1, Rev: 2},
		{ConvID: 92, ServerID: 1, Rev: 1},         // alice is not a member of 92
		{ConvID: reactConv, ServerID: 99, Rev: 1}, // no such message
		{ConvID: reactConv, ServerID: 2, Rev: 1},
	})
	must(t, err)
	p1 := before["alice"] + 1
	want := []chat.UserPts{{Pts: p1, PtsCount: 1}, {}, {}, {Pts: p1 + 1, PtsCount: 1}}
	if len(res) != len(want) {
		t.Fatalf("results = %+v, want one per item", res)
	}
	for i, w := range want {
		if res[i].Pts != w {
			t.Fatalf("item %d pts = %+v, want %+v (all: %+v)", i, res[i].Pts, w, res)
		}
	}
	if got := fx.pts("alice"); got != before["alice"]+2 {
		t.Fatalf("alice pts = %d, want %d: two items written", got, before["alice"]+2)
	}
	for _, u := range []string{"bob", "carol", "dave"} {
		if got := fx.pts(u); got != before[u] {
			t.Fatalf("%s pts moved %d -> %d: a react_read is in MY log only", u, before[u], got)
		}
	}
	if n := fx.n(`SELECT count(*) FROM user_updates WHERE kind = 'react_read' AND user_id <> 'alice'`); n != 0 {
		t.Fatalf("%d react_read rows in other logs, want 0", n)
	}
	type row struct{ pts, conv, sid, rev int64 }
	rows, err := f.p.pgx.Query(context.Background(),
		`SELECT pts, conv_id, server_id, rev FROM user_updates WHERE kind = 'react_read' AND user_id = 'alice' ORDER BY pts`)
	must(t, err)
	got, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var x row
		return x, r.Scan(&x.pts, &x.conv, &x.sid, &x.rev)
	})
	must(t, err)
	if len(got) != 2 || got[0] != (row{p1, reactConv, 1, 2}) || got[1] != (row{p1 + 1, reactConv, 2, 1}) {
		t.Fatalf("alice's react_read rows = %+v, want (conv %d, sid 1, rev 2) and (sid 2, rev 1)", got, reactConv)
	}
	if after := counts(); after != state {
		t.Fatalf("reaction state moved %v -> %v: REACT_READ stores nothing but the update", state, after)
	}
}

// TestReactReadOneTx: a failure before COMMIT leaves no react_read row and no pts for any item.
func TestReactReadOneTx(t *testing.T) {
	f, fx := reactSetup(t)
	boom := errors.New("injected failure before commit")
	f.beforeCommit = func(context.Context, pgx.Tx) error { return boom }
	pts := fx.pts("alice")
	_, err := f.AppendReactReads(context.Background(), "alice",
		[]reaction.ReadItem{{ConvID: reactConv, ServerID: 1, Rev: 1}, {ConvID: reactConv, ServerID: 2, Rev: 1}})
	if !errors.Is(err, boom) {
		t.Fatalf("err = %v, want the injected one", err)
	}
	if n := fx.n(`SELECT count(*) FROM user_updates WHERE kind = 'react_read'`); n != 0 || fx.pts("alice") != pts {
		t.Fatalf("%d react_read rows, alice pts %d -> %d: a failed batch must leave nothing", n, pts, fx.pts("alice"))
	}
}

// TestReactReadInDifference (§8.8, F2d): getDifference returns the `react_read` row as it was
// written, with the message's server_id and the REV it carries (the rev the reader had seen, not
// the message's current one), so a device that was offline clears its unread without an animation.
// Another member's log has no such row.
func TestReactReadInDifference(t *testing.T) {
	f, fx := reactSetup(t)
	ctx := context.Background()
	apply(t, f, reactBob, tap("b-1", 1, "like"))
	start := fx.pts("alice")
	_, err := f.AppendReactReads(ctx, "alice", []reaction.ReadItem{{ConvID: reactConv, ServerID: 1, Rev: 1}})
	must(t, err)
	apply(t, f, reactBob, tap("b-2", 1, "heart")) // the message moves to rev 2 after my READ
	page, err := f.p.Difference(ctx, "alice", start, 10)
	must(t, err)
	if len(page.Updates) != 2 || page.TooFar != nil {
		t.Fatalf("page = %+v, want the react_read and the later react", page)
	}
	u := page.Updates[0]
	if u.Kind != UpdateReactRead || u.Pts != start+1 || u.PtsCount != 1 || u.ConvID != reactConv || u.ServerID != 1 ||
		u.ReactRead == nil || *u.ReactRead != (chat.ReactReadInfo{ServerID: 1, Rev: 1}) || u.React != nil || u.Message != nil {
		t.Fatalf("update = %+v (react_read %+v), want react_read at pts %d for sid 1 rev 1", u, u.ReactRead, start+1)
	}
	if next := page.Updates[1]; next.Kind != UpdateReact || next.Rev != 2 || next.ReactRead != nil {
		t.Fatalf("second update = %+v, want the rev 2 react", next)
	}
	bobPage, err := f.p.Difference(ctx, "bob", 1, 100)
	must(t, err)
	for _, bu := range bobPage.Updates {
		if bu.Kind == UpdateReactRead {
			t.Fatalf("bob's log has %+v: react_read is mine only", bu)
		}
	}
}
