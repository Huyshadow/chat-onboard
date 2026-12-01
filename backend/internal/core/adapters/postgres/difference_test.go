package postgres

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

// sendN appends n messages from alice to conv, at server_id from+1 .. from+n.
func sendN(t *testing.T, st fixture, conv, from int64, n int) {
	t.Helper()
	for i := int64(1); i <= int64(n); i++ {
		_, _, err := st.Append(context.Background(), ptsMsg(conv, from+i, fmt.Sprintf("df-%d-%d", conv, from+i)))
		must(t, err)
	}
}

// TestDifferenceLogPage: the log answers the updates after pts in pts order, at most limit, with
// More while there are more; message updates carry the message joined by (conv_id, server_id).
func TestDifferenceLogPage(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7201)
	addMembers(t, st, 7201, "alice", "df-bob")
	sendN(t, st, 7201, 0, 5)

	page, err := st.Difference(ctx, "df-bob", 1, 3)
	must(t, err)
	if page.TooFar != nil || page.Pts != 5 || !page.More || len(page.Updates) != 3 {
		t.Fatalf("page = %+v, want updates 2..4 of 5, more", page)
	}
	for i, u := range page.Updates {
		want := int64(i + 2)
		if u.Pts != want || u.PtsCount != 1 || u.Kind != UpdateMessage || u.ConvID != 7201 || u.ServerID != want ||
			u.Message == nil || u.Message.ServerID != want || u.Message.Body != "hi" {
			t.Fatalf("update %d = %+v (message %+v), want pts/server_id %d with its message", i, u, u.Message, want)
		}
	}
	page, err = st.Difference(ctx, "df-bob", 4, 3)
	must(t, err)
	if page.More || len(page.Updates) != 1 || page.Updates[0].Pts != 5 {
		t.Fatalf("last page = %+v, want update 5 alone, no more", page)
	}
	page, err = st.Difference(ctx, "df-bob", 5, 3)
	must(t, err)
	if page.More || len(page.Updates) != 0 || page.Pts != 5 || page.TooFar != nil {
		t.Fatalf("up to date = %+v, want nothing at pts 5", page)
	}
}

// TestDifferenceExpandsRange (Ruling R1): a batch of 3 is ONE log row per member (pts_count 3), but
// getDifference answers one update per message, pts end−2..end with pts_count 1, each with its
// message and client_msg_id. A page that stops inside the range (limit 2) resumes at the next
// message, never repeating one.
func TestDifferenceExpandsRange(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7210)
	addMembers(t, st, 7210, "alice", "df-bob")
	sendN(t, st, 7210, 0, 1) // pts 1: a single message before the batch
	_, err := st.AppendBatch(ctx, batchOf(7210, 2, "rg-1", "rg-2", "rg-3"))
	must(t, err)
	if rows := updatesOf(t, st, 7210); len(rows) != 4 || rows[3].PtsCount != 3 {
		t.Fatalf("log rows = %+v, want one range row of 3 per member after the single message", rows)
	}

	page, err := st.Difference(ctx, "df-bob", 1, 10)
	must(t, err)
	if page.More || len(page.Updates) != 3 || page.Pts != 4 {
		t.Fatalf("page = %+v, want 3 updates up to pts 4", page)
	}
	for i, u := range page.Updates {
		pts, sid := int64(i+2), int64(i+2)
		if u.Pts != pts || u.PtsCount != 1 || u.Kind != UpdateMessage || u.ServerID != sid ||
			u.Message == nil || u.Message.ServerID != sid || u.Message.ClientMsgID != fmt.Sprint("rg-", i+1) {
			t.Fatalf("update %d = %+v (message %+v), want pts %d, count 1, server_id %d, client id rg-%d", i, u, u.Message, pts, sid, i+1)
		}
	}

	first, err := st.Difference(ctx, "df-bob", 0+1, 2)
	must(t, err)
	if !first.More || len(first.Updates) != 2 || first.Updates[1].Pts != 3 {
		t.Fatalf("limited page = %+v, want pts 2, 3 and more", first)
	}
	rest, err := st.Difference(ctx, "df-bob", 3, 2)
	must(t, err)
	if rest.More || len(rest.Updates) != 1 || rest.Updates[0].Pts != 4 || rest.Updates[0].ServerID != 4 {
		t.Fatalf("next page = %+v, want only pts 4 (server_id 4)", rest)
	}
}

// TestDifferenceLogKinds: a message carries its reactions and reaction_revision (F8), a recall
// carries its own row (kind recall, ref_seq), and a member update carries the conversation as it
// is now with its active members and the join point (G1).
func TestDifferenceLogKinds(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7202)
	addMembers(t, st, 7202, "alice", "df-bob")
	sendN(t, st, 7202, 0, 2) // df-bob pts 1, 2
	// df-bob's react on message 2, as a react batch leaves it in message_reactions (no log row here).
	exec(t, `INSERT INTO users (user_id, display_name) VALUES ('df-bob', 'df-bob') ON CONFLICT DO NOTHING`)
	exec(t, `INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count)
	         VALUES (7202, 2, 'df-bob', 'like', '00000000-0000-7000-8000-000000000001', 1)`)
	exec(t, `UPDATE messages SET reaction_revision = 1 WHERE conv_id = 7202 AND server_id = 2`)
	rc := ptsMsg(7202, 3, "df-rc")
	rc.Body, rc.Kind, rc.RefSeq = "", proto.KindRecall, 1
	_, _, err := st.Append(ctx, rc) // pts 3
	must(t, err)
	if _, err := st.AddMember(ctx, 7202, "df-carol"); err != nil { // pts 4
		t.Fatal(err)
	}

	page, err := st.Difference(ctx, "df-bob", 1, 10)
	must(t, err)
	if len(page.Updates) != 3 || page.More {
		t.Fatalf("page = %+v, want 3 updates", page)
	}
	m := page.Updates[0]
	if m.Kind != UpdateMessage || m.Message == nil || m.Message.ReactionRevision < 1 || len(m.Message.Reactions) != 1 ||
		m.Message.Reactions[0] != (chat.Reaction{User: "df-bob", ReactKey: m.Message.Reactions[0].ReactKey, Count: 1}) {
		t.Fatalf("message update = %+v (message %+v), want server_id 2 with df-bob's react and its revision", m, m.Message)
	}
	r := page.Updates[1]
	if r.Kind != UpdateRecall || r.ServerID != 3 || r.Message == nil || r.Message.Kind != proto.KindRecall || r.Message.RefSeq != 1 {
		t.Fatalf("recall update = %+v (message %+v), want the recall row 3 pointing at 1", r, r.Message)
	}
	a := page.Updates[2]
	if a.Kind != UpdateMemberAdd || a.ServerID != 3 || a.Message != nil || a.Conv == nil || a.Conv.ConvID != 7202 ||
		fmt.Sprint(a.Conv.Members) != "[alice df-bob df-carol]" {
		t.Fatalf("member_add update = %+v (conv %+v), want conv 7202 with 3 members at server_id 3", a, a.Conv)
	}
}

// TestDifferenceLogConvUpdate: CreateConversation's conv update carries kind, title and members.
func TestDifferenceLogConvUpdate(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	w := word(t)
	ann, ben, cy := account(t, st, "ann"+w, "Ann"), account(t, st, "ben"+w, "Ben"), account(t, st, "cy"+w, "Cy")
	first, err := st.CreateConversation(ctx, NewConversation{Creator: ann, Kind: "group", Title: "First", Members: []string{ben, cy}})
	must(t, err) // ben pts 1
	c, err := st.CreateConversation(ctx, NewConversation{Creator: ann, Kind: "group", Title: "Lunch", Members: []string{ben, cy}})
	must(t, err) // ben pts 2
	cleanupConvs(t, st, first.ConvID, c.ConvID)

	page, err := st.Difference(ctx, ben, 0, 10)
	must(t, err)
	if page.TooFar == nil || page.TooFar.Pts != 2 || len(page.TooFar.Convs) != 2 {
		t.Fatalf("pts 0 = %+v, want the too-far snapshot at pts 2 with both groups (a new device)", page)
	}
	page, err = st.Difference(ctx, ben, 1, 10)
	must(t, err)
	if len(page.Updates) != 1 {
		t.Fatalf("page = %+v, want the conv update", page)
	}
	u := page.Updates[0]
	if u.Kind != UpdateConv || u.ConvID != c.ConvID || u.ServerID != 0 || u.Conv == nil || u.Conv.Kind != "group" ||
		u.Conv.Title == nil || *u.Conv.Title != "Lunch" || fmt.Sprint(u.Conv.Members) != fmt.Sprint([]string{ann, ben, cy}) {
		t.Fatalf("conv update = %+v (conv %+v), want group Lunch with %s, %s and %s", u, u.Conv, ann, ben, cy)
	}
}

// ageUpdates makes user's updates with pts <= upto look days old.
func ageUpdates(t *testing.T, st fixture, user string, upto int64, days int) {
	t.Helper()
	if _, err := st.pgx.Exec(context.Background(),
		`UPDATE user_updates SET created_at = now() - make_interval(days => $3) WHERE user_id = $1 AND pts <= $2`,
		user, upto, days); err != nil {
		t.Fatal(err)
	}
}

// TestPruneUpdatesByPts (F6): the cutoff is the highest pts written before the 7-day mark; every
// row at or below it goes (even one written later, so the log has no hole) and pruned_upto
// records it. A quiet account (all rows old) is pruned to its current pts and is NOT too far.
func TestPruneUpdatesByPts(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7203, 7204)
	addMembers(t, st, 7203, "alice", "df-bob")
	addMembers(t, st, 7204, "alice", "df-quiet")
	sendN(t, st, 7203, 0, 50)
	sendN(t, st, 7204, 0, 3)
	ageUpdates(t, st, "df-bob", 39, 8)
	// pts 37 was written "recently" though it is below the cutoff: pruned anyway (by pts).
	if _, err := st.pgx.Exec(ctx, `UPDATE user_updates SET created_at = now() WHERE user_id = 'df-bob' AND pts = 37`); err != nil {
		t.Fatal(err)
	}
	ageUpdates(t, st, "df-quiet", 3, 30)

	n, err := st.PruneUpdates(ctx, time.Now().Add(-7*24*time.Hour))
	must(t, err)
	if n != 39+3 {
		t.Fatalf("pruned %d rows, want 39 of df-bob and 3 of df-quiet", n)
	}
	var lo, pruned int64
	must(t, st.pgx.QueryRow(ctx, `SELECT min(pts) FROM user_updates WHERE user_id = 'df-bob'`).Scan(&lo))
	must(t, st.pgx.QueryRow(ctx, `SELECT pruned_upto FROM user_pts WHERE user_id = 'df-bob'`).Scan(&pruned))
	if lo != 40 || pruned != 39 {
		t.Fatalf("df-bob: lowest pts %d, pruned_upto %d; want 40 and 39", lo, pruned)
	}
	if page, err := st.Difference(ctx, "df-bob", 39, 100); err != nil || page.TooFar != nil || len(page.Updates) != 11 {
		t.Fatalf("pts 39 after prune = %d updates, too far %v (err %v); want 40..50", len(page.Updates), page.TooFar, err)
	}
	if page, err := st.Difference(ctx, "df-bob", 38, 100); err != nil || page.TooFar == nil {
		t.Fatalf("pts 38 after prune = %+v (err %v), want too far", page, err)
	}
	if page, err := st.Difference(ctx, "df-quiet", 3, 100); err != nil || page.TooFar != nil || len(page.Updates) != 0 || page.Pts != 3 {
		t.Fatalf("quiet account at its pts = %+v (err %v), want nothing new, not too far", page, err)
	}
	if n, err := st.PruneUpdates(ctx, time.Now().Add(-7*24*time.Hour)); err != nil || n != 0 {
		t.Fatalf("second prune = %d (err %v), want 0", n, err)
	}
}

// TestDifferenceTooFarSnapshot (F6, D2): below pruned_upto the log answers the snapshot: the
// current pts and every conversation the user is an active member of, with its last server_id
// and the user's read cursor. Conversations the user left are not listed.
func TestDifferenceTooFarSnapshot(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7205, 7206, 7207)
	addMembers(t, st, 7205, "alice", "df-bob")
	addMembers(t, st, 7206, "alice", "df-bob")
	addMembers(t, st, 7207, "alice", "df-bob")
	sendN(t, st, 7205, 0, 4)
	sendN(t, st, 7207, 0, 1)
	must(t, st.SaveCursors(ctx, []chat.ReceiptState{{ConvID: 7205, User: "df-bob", DeliveredID: 3, ReadID: 2}}))
	if _, err := st.RemoveMember(ctx, 7207, "df-bob"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.pgx.Exec(ctx, `UPDATE user_pts SET pruned_upto = 3 WHERE user_id = 'df-bob'`); err != nil {
		t.Fatal(err)
	}
	cur := ptsOf(t, st, "df-bob")
	page, err := st.Difference(ctx, "df-bob", 2, 100)
	must(t, err)
	if page.TooFar == nil || page.TooFar.Pts != cur || page.Pts != cur || len(page.Updates) != 0 {
		t.Fatalf("pts 2 = %+v, want too far at pts %d", page, cur)
	}
	got := map[int64]chat.ConvHead{}
	for _, h := range page.TooFar.Convs {
		got[h.ConvID] = h
	}
	if got[7205] != (chat.ConvHead{ConvID: 7205, LastServerID: 4, ReadID: 2, LastTS: headTS(t, st, 7205)}) ||
		got[7206] != (chat.ConvHead{ConvID: 7206}) {
		t.Fatalf("convs = %+v, want 7205 at 4 read 2 and 7206 empty", page.TooFar.Convs)
	}
	if _, ok := got[7207]; ok {
		t.Fatalf("convs = %+v lists 7207, which df-bob left", page.TooFar.Convs)
	}
}

// headTS is the created_at (Unix ms) of conv's newest message, 0 when it has none.
func headTS(t *testing.T, st fixture, conv int64) int64 {
	t.Helper()
	var ts int64
	must(t, st.pgx.QueryRow(context.Background(), `
		SELECT COALESCE((SELECT (extract(epoch FROM created_at) * 1000)::bigint FROM messages
		                  WHERE conv_id = $1 ORDER BY server_id DESC LIMIT 1), 0)`, conv).Scan(&ts))
	return ts
}

// TestTooFarHeadsCarryLastMessageTime (v1/1 review M2): each head carries its newest message's
// time, so a client can rank chats by recency. server_id counts a chat's messages, not how recent
// it is: a long-dead busy group must not outrank yesterday's 1:1.
func TestTooFarHeadsCarryLastMessageTime(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7210, 7211)
	addMembers(t, st, 7210, "alice", "df-recent")
	addMembers(t, st, 7211, "alice", "df-recent")
	sendN(t, st, 7210, 0, 30)
	sendN(t, st, 7211, 0, 2)
	if _, err := st.pgx.Exec(ctx, `UPDATE messages SET created_at = now() - interval '30 days' WHERE conv_id = 7210`); err != nil {
		t.Fatal(err)
	}
	page, err := st.Difference(ctx, "df-recent", 0, 100)
	must(t, err)
	if page.TooFar == nil {
		t.Fatalf("pts 0 = %+v, want too far", page)
	}
	got := map[int64]chat.ConvHead{}
	for _, h := range page.TooFar.Convs {
		got[h.ConvID] = h
	}
	busy, recent := got[7210], got[7211]
	if busy.LastServerID != 30 || recent.LastServerID != 2 || busy.LastTS != headTS(t, st, 7210) || recent.LastTS != headTS(t, st, 7211) {
		t.Fatalf("heads = %+v, want 7210 at 30 and 7211 at 2, each with its newest message's time", page.TooFar.Convs)
	}
	if busy.LastTS <= 0 || recent.LastTS <= busy.LastTS {
		t.Fatalf("last_ts 7210 = %d, 7211 = %d; want the recent chat newer than the dead busy one", busy.LastTS, recent.LastTS)
	}
}

// TestHistoryPages: the newest limit messages oldest first when before is 0, then the limit just
// below before, each with its reactions.
func TestHistoryPages(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7208)
	addMembers(t, st, 7208, "alice", "df-bob")
	sendN(t, st, 7208, 0, 120)
	first, err := st.History(ctx, 7208, 0, 50)
	must(t, err)
	older, err := st.History(ctx, 7208, 71, 50)
	must(t, err)
	oldest, err := st.History(ctx, 7208, 11, 50)
	must(t, err)
	if len(first) != 50 || first[0].ServerID != 71 || first[49].ServerID != 120 ||
		len(older) != 50 || older[0].ServerID != 21 || older[49].ServerID != 70 ||
		len(oldest) != 10 || oldest[0].ServerID != 1 {
		t.Fatalf("pages = %d (%d..), %d (%d..), %d; want 71..120, 21..70, 1..10",
			len(first), first[0].ServerID, len(older), older[0].ServerID, len(oldest))
	}
}

// TestDifferenceClientAhead (review ruling): a client at pts 500 while the server is at 40 means
// the server lost state (a DB wipe); its log can't answer, so it gets the snapshot at pts 40.
func TestDifferenceClientAhead(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7209)
	addMembers(t, st, 7209, "alice", "df-ahead")
	sendN(t, st, 7209, 0, 40)
	page, err := st.Difference(ctx, "df-ahead", 500, 100)
	must(t, err)
	if page.TooFar == nil || page.TooFar.Pts != 40 || page.Pts != 40 || len(page.Updates) != 0 ||
		len(page.TooFar.Convs) != 1 || page.TooFar.Convs[0] != (chat.ConvHead{ConvID: 7209, LastServerID: 40, LastTS: headTS(t, st, 7209)}) {
		t.Fatalf("pts 500 vs server 40 = %+v (too far %+v), want the snapshot at pts 40", page, page.TooFar)
	}
	if page, err := st.Difference(ctx, "df-ahead", 40, 100); err != nil || page.TooFar != nil {
		t.Fatalf("pts 40 (equal) = %+v (err %v), want an empty page, not too far", page, err)
	}
}

// TestDifferenceReactCarriesFullSetAndOp (§8.8, F2d): a `react` row of the log is joined with the
// message's CURRENT full reaction set (every member's count per react) and with the op that wrote it,
// read from react_ops by (conv_id, server_id, rev = user_updates.rev), so a client can match its own
// tap by client_react_id.
func TestDifferenceReactCarriesFullSetAndOp(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7203)
	addMembers(t, st, 7203, "alice", "df-bob")
	sendN(t, st, 7203, 0, 2) // alice's pts 1, 2
	bob := reaction.Actor{User: "df-bob", Device: "pc"}
	res, err := NewFrames(st.Pool).ApplyBatch(ctx, bob, 7203, []reaction.Item{
		{ClientReactID: "df-r1", ServerID: 2, ReactKey: "like", Op: reaction.OpAdd},
		{ClientReactID: "df-r2", ServerID: 2, ReactKey: "heart", Op: reaction.OpAdd, Effect: reaction.EffectBig}})
	must(t, err)

	page, err := st.Difference(ctx, "alice", 2, 10)
	must(t, err)
	if len(page.Updates) != 2 || page.More {
		t.Fatalf("page = %+v, want the two react updates", page)
	}
	wantSet := []chat.Reaction{{User: "df-bob", ReactKey: "heart", Count: 1}, {User: "df-bob", ReactKey: "like", Count: 1}}
	for i, u := range page.Updates {
		want := int64(i + 1)
		if u.Kind != UpdateReact || u.Pts != 2+want || u.PtsCount != 1 || u.ServerID != 2 || u.Rev != want || u.React == nil ||
			u.React.Rev != want || u.React.ServerID != 2 || fmt.Sprint(u.React.Rows) != fmt.Sprint(wantSet) {
			t.Fatalf("update %d = %+v (react %+v), want pts %d rev %d and the full set %v", i, u, u.React, 2+want, want, wantSet)
		}
		op := u.React.Op
		if op == nil || op.ClientReactID != fmt.Sprintf("df-r%d", want) || op.User != "df-bob" || op.Device != "pc" ||
			op.Op != "add" || op.Rev != want || op.ReactKey != []string{"like", "heart"}[i] || op.Effect != []string{"", "big"}[i] {
			t.Fatalf("update %d op = %+v", i, op)
		}
	}
	if res[0].Pts["alice"].Pts != 3 || res[1].Pts["alice"].Pts != 4 {
		t.Fatalf("the batch's pts for alice = %v %v, want 3 and 4", res[0].Pts["alice"], res[1].Pts["alice"])
	}
}

// TestTooFarHistoryCarriesReactions (F8): a device that is too far behind rebuilds from the snapshot
// and history, and each history row carries the message's reaction rows and its reaction_rev, so it
// shows the right counts without the react updates it missed.
func TestTooFarHistoryCarriesReactions(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7204)
	addMembers(t, st, 7204, "alice", "df-bob")
	sendN(t, st, 7204, 0, 2)
	_, err := NewFrames(st.Pool).ApplyBatch(ctx, reaction.Actor{User: "df-bob", Device: "pc"}, 7204, []reaction.Item{
		{ClientReactID: "tf-1", ServerID: 1, ReactKey: "like", Op: reaction.OpAdd},
		{ClientReactID: "tf-2", ServerID: 1, ReactKey: "like", Op: reaction.OpAdd}})
	must(t, err)

	page, err := st.Difference(ctx, "alice", 0, 10)
	must(t, err)
	var head int64
	if page.TooFar != nil {
		for _, c := range page.TooFar.Convs {
			if c.ConvID == 7204 {
				head = c.LastServerID
			}
		}
	}
	if head != 2 {
		t.Fatalf("page = %+v, want the too_far snapshot with conv 7204 at head 2", page)
	}
	rows, err := st.History(ctx, 7204, 0, 50)
	must(t, err)
	if len(rows) != 2 || rows[0].ReactionRevision != 2 || fmt.Sprint(rows[0].Reactions) != fmt.Sprint([]chat.Reaction{{User: "df-bob", ReactKey: "like", Count: 2}}) ||
		rows[1].ReactionRevision != 0 || len(rows[1].Reactions) != 0 {
		t.Fatalf("history = %+v, want message 1 with bob's 2 likes at rev 2 and message 2 bare", rows)
	}
}
