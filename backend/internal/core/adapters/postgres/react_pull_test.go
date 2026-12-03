package postgres

import (
	"context"
	"fmt"
	"testing"
	"time"

	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

// pull asks the pull use case (real clock) for user and fails the test on an error.
func pull(t *testing.T, f *Frames, user string, req reaction.PullRequest) reaction.PullResult {
	t.Helper()
	res, err := appreaction.NewService(appreaction.Deps{Store: f}).Pull(context.Background(), reaction.Actor{User: user, Device: "pc"}, req)
	if err != nil {
		t.Fatalf("Pull(%s): %v", user, err)
	}
	return res
}

func known(pairs ...int64) []reaction.PullKnown {
	var out []reaction.PullKnown
	for i := 0; i+1 < len(pairs); i += 2 {
		out = append(out, reaction.PullKnown{Msg: pairs[i], Rev: pairs[i+1]})
	}
	return out
}

func pullOne(t *testing.T, f *Frames, user string, c reaction.PullChat) reaction.PulledChat {
	t.Helper()
	res := pull(t, f, user, reaction.PullRequest{Chats: []reaction.PullChat{c}})
	if len(res.Chats) != 1 || res.Chats[0].Conv != c.Conv {
		t.Fatalf("chats = %+v", res.Chats)
	}
	return res.Chats[0]
}

func msgIDs(c reaction.PulledChat) []int64 {
	out := []int64{}
	for _, m := range c.Msgs {
		out = append(out, m.Msg)
	}
	return out
}

func wantIDs(t *testing.T, c reaction.PulledChat, want ...int64) {
	t.Helper()
	if want == nil {
		want = []int64{}
	}
	if fmt.Sprint(msgIDs(c)) != fmt.Sprint(want) {
		t.Fatalf("msgs = %v, want %v (%+v)", msgIDs(c), want, c)
	}
}

// legacyApply writes what the REACT path wrote BEFORE the react log: each member's absolute count in
// message_reactions, +1 on the message's reaction_revision per real change, and a react_ops row with that
// rev. REACT no longer writes any of that (it appends log rows), but the totals-based pull and history still
// read these tables until the log pull replaces them, so their tests seed them with this helper. It is
// deleted with them.
func legacyApply(t *testing.T, f *Frames, a reaction.Actor, items ...reaction.Item) {
	t.Helper()
	legacyApplyIn(t, pgFixture{t: t, p: f.p}, reactConv, a, items...)
}

func legacyApplyIn(t *testing.T, fx pgFixture, conv int64, a reaction.Actor, items ...reaction.Item) {
	t.Helper()
	fx.exec(`INSERT INTO users (user_id, display_name) VALUES ($1, $1) ON CONFLICT DO NOTHING`, a.User)
	fx.exec(`INSERT INTO devices (user_id, device_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, a.User, a.Device)
	for _, it := range items {
		var rev int64
		var count any
		switch it.Op {
		case reaction.OpAdd:
			fx.exec(`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count)
			         SELECT $1, $2, $3, react_key, react_id, 1 FROM reacts WHERE react_key = $4 AND status = 'published'
			         ON CONFLICT (conv_id, message_seq, user_id, react_key) DO UPDATE SET count = message_reactions.count + 1, updated_at = now()`,
				conv, it.ServerID, a.User, it.ReactKey)
			count = fx.n(`SELECT count FROM message_reactions WHERE conv_id = $1 AND message_seq = $2 AND user_id = $3 AND react_key = $4`,
				conv, it.ServerID, a.User, it.ReactKey)
		default:
			if fx.n(`SELECT count(*) FROM message_reactions WHERE conv_id = $1 AND message_seq = $2 AND user_id = $3 AND ($4 = '' OR react_key = $4)`,
				conv, it.ServerID, a.User, it.ReactKey) == 0 {
				break // an empty clear changes nothing: its react_ops row has rev 0
			}
			fx.exec(`DELETE FROM message_reactions WHERE conv_id = $1 AND message_seq = $2 AND user_id = $3 AND ($4 = '' OR react_key = $4)`,
				conv, it.ServerID, a.User, it.ReactKey)
			count = 0
		}
		if count != nil {
			rev = int64(fx.n(`UPDATE messages SET reaction_revision = reaction_revision + 1 WHERE conv_id = $1 AND server_id = $2 RETURNING reaction_revision`, conv, it.ServerID))
		}
		var key any
		if it.ReactKey != "" {
			key = it.ReactKey
		}
		fx.exec(`INSERT INTO react_ops (user_id, device_id, client_react_id, conv_id, server_id, rev, react_key, op, status, count, created_at)
		         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'ok', $9, clock_timestamp())`,
			a.User, a.Device, it.ClientReactID, conv, it.ServerID, rev, key, it.Op.String(), count)
	}
}

// dbNow is the database clock, what created_at / updated_at are stamped with.
func (f pgFixture) dbNow() time.Time {
	f.t.Helper()
	var now time.Time
	if err := f.p.pgx.QueryRow(context.Background(), `SELECT now()`).Scan(&now); err != nil {
		f.t.Fatal(err)
	}
	return now
}

// TestPullOnlyNewerRevs: the client holds m1 at rev 1 and m2 at rev 1; the server has m1 at 2 and m2 at 1
// -> only m1 comes back, with the counts of everybody and the caller's own emojis.
func TestPullOnlyNewerRevs(t *testing.T) {
	f, _ := reactSetup(t)
	legacyApply(t, f, reactBob, tap("b1", 1, "like"), tap("b2", 1, "like"))
	legacyApply(t, f, reactCarol, tap("c1", 2, "heart"))
	got := pullOne(t, f, "bob", reaction.PullChat{Conv: reactConv, Msgs: known(1, 1, 2, 1)})
	wantIDs(t, got, 1)
	m := got.Msgs[0]
	if m.Rev != 2 || fmt.Sprint(m.Counts) != "map[like:2]" || fmt.Sprint(m.Mine) != "[like]" || fmt.Sprint(m.MineCounts) != "map[like:2]" {
		t.Fatalf("m1 = %+v", m)
	}
}

// TestPullRevZeroMeansNothingLocal: rev 0 is "nothing local", so any reaction is newer; a message at rev 0
// on the server is not.
func TestPullRevZeroMeansNothingLocal(t *testing.T) {
	f, fx := reactSetup(t)
	fx.AddMessage(reactConv, 3)
	legacyApply(t, f, reactBob, tap("b", 2, "like"))
	got := pullOne(t, f, "carol", reaction.PullChat{Conv: reactConv, Msgs: known(2, 0, 3, 0)})
	wantIDs(t, got, 2)
	if got.Msgs[0].Rev != 1 || len(got.Msgs[0].Mine) != 0 || got.Msgs[0].Mine == nil || len(got.Msgs[0].MineCounts) != 0 || got.Msgs[0].MineCounts == nil {
		t.Fatalf("m2 = %+v, want rev 1 and an empty (non-nil) mine and mine_counts", got.Msgs[0])
	}
}

// TestPullReturnsClearedMessageWithEmptyCounts: everything was cleared after the client's rev: the answer
// carries the new rev with no counts, so the client can drop its chips.
func TestPullReturnsClearedMessageWithEmptyCounts(t *testing.T) {
	f, _ := reactSetup(t)
	legacyApply(t, f, reactBob, tap("b", 1, "like"))
	legacyApply(t, f, reactBob, clearTaps("c", 1))
	got := pullOne(t, f, "carol", reaction.PullChat{Conv: reactConv, Msgs: known(1, 1)})
	wantIDs(t, got, 1)
	if m := got.Msgs[0]; m.Rev != 2 || len(m.Counts) != 0 || m.Counts == nil {
		t.Fatalf("m1 = %+v, want rev 2 and empty counts", m)
	}
}

// TestPullWhoOnlyOnMyMsgs: the full who list (user, emoji, reacted_at) is on the caller's own messages only.
func TestPullWhoOnlyOnMyMsgs(t *testing.T) {
	f, fx := reactSetup(t)
	fx.append(chat.NewMessage{ConvID: reactConv, ServerID: 3, SenderUser: "bob", SenderDevice: "laptop", ClientMsgID: "bob-3", Body: "yo"})
	legacyApply(t, f, reactBob, tap("b1", 1, "like"))
	legacyApply(t, f, reactCarol, tap("c1", 1, "heart"), tap("c2", 3, "like"))
	legacyApply(t, f, reactAlice, tap("a1", 3, "heart"))
	before := time.Now().Add(-time.Minute)

	got := pullOne(t, f, "alice", reaction.PullChat{Conv: reactConv, Msgs: known(1, 0, 3, 0)})
	wantIDs(t, got, 1, 3)
	mine, other := got.Msgs[0], got.Msgs[1]
	if len(mine.Who) != 2 || mine.Who[0].User != "bob" || mine.Who[0].Emoji != "like" ||
		mine.Who[1].User != "carol" || mine.Who[1].Emoji != "heart" || mine.Who[0].ReactedAt.Before(before) {
		t.Fatalf("who on my message = %+v", mine.Who)
	}
	if other.Who != nil {
		t.Fatalf("who on bob's message = %+v, want none", other.Who)
	}
	if fmt.Sprint(other.Counts) != "map[heart:1 like:1]" || fmt.Sprint(other.Mine) != "[heart]" {
		t.Fatalf("bob's message = %+v", other)
	}
}

// TestPullDeltaSinceAddsChangedMsgs: with since, messages changed after it come back although the client did
// not list them; a listed message at its known rev stays out.
func TestPullDeltaSinceAddsChangedMsgs(t *testing.T) {
	f, fx := reactSetup(t)
	fx.AddMessage(reactConv, 3)
	legacyApply(t, f, reactBob, tap("b1", 1, "like")) // m1 rev 1, before since
	t0 := fx.dbNow()
	legacyApply(t, f, reactCarol, tap("c1", 3, "heart")) // m3 changes after t0, not in msgs
	got := pullOne(t, f, "alice", reaction.PullChat{Conv: reactConv, Since: &t0, Msgs: known(1, 1)})
	wantIDs(t, got, 3)
	if got.Msgs[0].Rev != 1 || fmt.Sprint(got.Msgs[0].Counts) != "map[heart:1]" {
		t.Fatalf("m3 = %+v", got.Msgs[0])
	}
	// A listed message that is newer than the client's rev still comes back (once).
	legacyApply(t, f, reactCarol, tap("c2", 1, "like"))
	got = pullOne(t, f, "alice", reaction.PullChat{Conv: reactConv, Since: &t0, Msgs: known(1, 1)})
	wantIDs(t, got, 1, 3)
	// An empty clear after since changes nothing and is not a change.
	t1 := fx.dbNow()
	legacyApply(t, f, reactCarol, clearKey("c3", 2, "like"))
	wantIDs(t, pullOne(t, f, "alice", reaction.PullChat{Conv: reactConv, Since: &t1}))
}

// TestPullSinceOlderThan7dIsLogExpired: that chat answers only LOG_EXPIRED; the other chats of the call are fine.
func TestPullSinceOlderThan7dIsLogExpired(t *testing.T) {
	f, fx := reactSetup(t)
	fx.AddMember(92, "alice")
	fx.AddMember(92, "bob")
	fx.AddMessage(92, 1)
	legacyApply(t, f, reactAlice, tap("a1", 1, "like"))
	legacyApplyIn(t, fx, 92, reactBob, tap("b1", 1, "like"))
	old := time.Now().Add(-reaction.LogRetention - time.Hour)
	recent := time.Now().Add(-reaction.LogRetention + time.Hour)
	res := pull(t, f, "alice", reaction.PullRequest{Chats: []reaction.PullChat{
		{Conv: reactConv, Since: &old, Msgs: known(1, 0)},
		{Conv: 92, Msgs: known(1, 0)},
	}})
	if c := res.Chats[0]; c.Conv != reactConv || c.Status != reaction.PullChatLogExpired || c.Msgs != nil || c.LatestOnMine != nil {
		t.Fatalf("expired chat = %+v", c)
	}
	if c := res.Chats[1]; c.Status != "" || len(c.Msgs) != 1 || c.Msgs[0].Rev != 1 {
		t.Fatalf("other chat = %+v", c)
	}
	// Just inside the retention is a normal delta.
	if c := pullOne(t, f, "alice", reaction.PullChat{Conv: reactConv, Since: &recent}); c.Status != "" {
		t.Fatalf("a 6d23h old since = %+v", c)
	}
}

// TestPullSnapshotNewest200WithReactionsOnly: 250 messages, reactions on 30 of the newest 200, one on an older
// message and one cleared again: the snapshot is exactly those 30, whatever the client holds.
func TestPullSnapshotNewest200WithReactionsOnly(t *testing.T) {
	f, fx := reactSetup(t)
	for sid := int64(3); sid <= 250; sid++ {
		fx.AddMessage(reactConv, sid)
	}
	legacyApply(t, f, reactBob, tap("old", 10, "like")) // outside the newest 200 (51..250)
	var items []reaction.Item
	for sid := int64(100); sid < 130; sid++ {
		items = append(items, tap(fmt.Sprintf("n%d", sid), sid, "heart"))
	}
	legacyApply(t, f, reactBob, items...)
	legacyApply(t, f, reactBob, tap("gone", 200, "like"), clearTaps("gone-c", 200)) // rev 2, no reactions left

	res := pull(t, f, "carol", reaction.PullRequest{Queue: reaction.PullQueueScheduled, Mode: reaction.PullModeSnapshot,
		Chats: []reaction.PullChat{{Conv: reactConv, Max: 200, Msgs: known(100, 99)}}})
	c := res.Chats[0]
	if len(c.Msgs) != 30 {
		t.Fatalf("snapshot has %d msgs, want 30", len(c.Msgs))
	}
	for i, m := range c.Msgs {
		if m.Msg != int64(100+i) || m.Rev != 1 || fmt.Sprint(m.Counts) != "map[heart:1]" {
			t.Fatalf("msg %d = %+v", i, m)
		}
	}
	// A smaller max looks at fewer messages: the newest 100 are 151..250, none has a reaction.
	c = pull(t, f, "carol", reaction.PullRequest{Mode: reaction.PullModeSnapshot, Chats: []reaction.PullChat{{Conv: reactConv, Max: 100}}}).Chats[0]
	wantIDs(t, c)
}

// TestPullOmitsRecalled (C6): a recalled message and the recall row are not answered, in a dirty pull or a snapshot.
func TestPullOmitsRecalled(t *testing.T) {
	f, fx := reactSetup(t)
	legacyApply(t, f, reactBob, tap("b1", 1, "like"), tap("b2", 2, "like"))
	fx.Recall(reactConv, 1) // the recall is row 3
	wantIDs(t, pullOne(t, f, "carol", reaction.PullChat{Conv: reactConv, Msgs: known(1, 0, 2, 0, 3, 0)}), 2)
	c := pull(t, f, "carol", reaction.PullRequest{Mode: reaction.PullModeSnapshot, Chats: []reaction.PullChat{{Conv: reactConv}}}).Chats[0]
	wantIDs(t, c, 2)
	t0 := time.Now().Add(-time.Hour)
	wantIDs(t, pullOne(t, f, "carol", reaction.PullChat{Conv: reactConv, Since: &t0}), 2)
}

// TestPullNotMemberForbidden (P8): a stranger and a member who left get FORBIDDEN for that chat, nothing else of it.
func TestPullNotMemberForbidden(t *testing.T) {
	f, fx := reactSetup(t)
	legacyApply(t, f, reactBob, tap("b1", 1, "like"))
	for _, user := range []string{"dave", "carol"} {
		if user == "carol" {
			fx.RemoveMember(reactConv, "carol")
		}
		c := pullOne(t, f, user, reaction.PullChat{Conv: reactConv, Msgs: known(1, 0)})
		if c.Status != reaction.PullChatForbidden || c.Msgs != nil || c.LatestOnMine != nil {
			t.Fatalf("%s: chat = %+v, want only FORBIDDEN", user, c)
		}
	}
}

// TestPullLatestOnMineIsNewestByOthers: the newest reaction of somebody else on a message I sent; mine do not count,
// and a non-sender has none.
func TestPullLatestOnMineIsNewestByOthers(t *testing.T) {
	f, _ := reactSetup(t)
	if got := pullOne(t, f, "alice", reaction.PullChat{Conv: reactConv}); got.LatestOnMine != nil {
		t.Fatalf("no reactions yet: latest_on_mine = %+v", got.LatestOnMine)
	}
	legacyApply(t, f, reactBob, tap("b1", 1, "like"))
	legacyApply(t, f, reactCarol, tap("c1", 2, "heart"))
	legacyApply(t, f, reactAlice, tap("a1", 1, "heart")) // mine, newest of all: does not count
	got := pullOne(t, f, "alice", reaction.PullChat{Conv: reactConv})
	l := got.LatestOnMine
	if l == nil || l.Msg != 2 || l.User != "carol" || l.Emoji != "heart" || l.ReactedAt.IsZero() {
		t.Fatalf("latest_on_mine = %+v, want carol's heart on 2", l)
	}
	legacyApply(t, f, reactBob, tap("b2", 1, "like")) // bob again: his row is newer now
	l = pullOne(t, f, "alice", reaction.PullChat{Conv: reactConv}).LatestOnMine
	if l == nil || l.Msg != 1 || l.User != "bob" {
		t.Fatalf("latest_on_mine = %+v, want bob on 1", l)
	}
	if got := pullOne(t, f, "bob", reaction.PullChat{Conv: reactConv}); got.LatestOnMine != nil {
		t.Fatalf("bob sent nothing: latest_on_mine = %+v", got.LatestOnMine)
	}
	legacyApply(t, f, reactCarol, tap("c2", 1, "like"))
	f.p.pgx.Exec(context.Background(), `UPDATE messages SET recalled_at = now() WHERE conv_id = $1 AND server_id = 1`, reactConv)
	if l := pullOne(t, f, "alice", reaction.PullChat{Conv: reactConv}).LatestOnMine; l == nil || l.Msg != 2 {
		t.Fatalf("after recalling 1: latest_on_mine = %+v, want 2", l)
	}
}

// TestPullLatestOnMineOnlyNewest200: latest_on_mine looks at the chat's newest SnapshotMax messages only, so its
// cost stays bounded in a long chat; a newer reaction on an older message of mine is not the chat list's line.
func TestPullLatestOnMineOnlyNewest200(t *testing.T) {
	f, fx := reactSetup(t)
	for sid := int64(3); sid <= 250; sid++ {
		fx.AddMessage(reactConv, sid)
	}
	legacyApply(t, f, reactBob, tap("in", 240, "like"))
	legacyApply(t, f, reactCarol, tap("out", 10, "heart")) // newest in time, but 10 is outside the newest 200 (51..250)
	l := pullOne(t, f, "alice", reaction.PullChat{Conv: reactConv}).LatestOnMine
	if l == nil || l.Msg != 240 || l.User != "bob" {
		t.Fatalf("latest_on_mine = %+v, want bob's like on 240", l)
	}
}

// TestPullSyncedAtIsServerTime: synced_at is the clock read before the data, in UTC; the client's own
// clock plays no part.
func TestPullSyncedAtIsServerTime(t *testing.T) {
	f, _ := reactSetup(t)
	fixed := time.Date(2026, 12, 1, 10, 0, 0, 5000, time.FixedZone("x", 7*3600))
	svc := appreaction.NewService(appreaction.Deps{Store: f, Now: func() time.Time { return fixed }})
	res, err := svc.Pull(context.Background(), reactAlice, reaction.PullRequest{Chats: []reaction.PullChat{{Conv: reactConv}}})
	if err != nil || !res.SyncedAt.Equal(fixed) || res.SyncedAt.Location() != time.UTC {
		t.Fatalf("synced_at = %v (err %v), want %v in UTC", res.SyncedAt, err, fixed)
	}
	before := time.Now()
	res = pull(t, f, "alice", reaction.PullRequest{Chats: []reaction.PullChat{{Conv: reactConv}}})
	if res.SyncedAt.Before(before) || res.SyncedAt.After(time.Now()) {
		t.Fatalf("synced_at = %v, want a time of this call", res.SyncedAt)
	}
}

// TestPullChatsInRequestOrder: one call over several chats answers each, in the request order.
func TestPullChatsInRequestOrder(t *testing.T) {
	f, fx := reactSetup(t)
	fx.AddMember(93, "alice")
	fx.AddMessage(93, 1)
	res := pull(t, f, "alice", reaction.PullRequest{Chats: []reaction.PullChat{{Conv: 93}, {Conv: reactConv}, {Conv: 777}}})
	if len(res.Chats) != 3 || res.Chats[0].Conv != 93 || res.Chats[1].Conv != reactConv ||
		res.Chats[2].Conv != 777 || res.Chats[2].Status != reaction.PullChatForbidden {
		t.Fatalf("chats = %+v", res.Chats)
	}
}
