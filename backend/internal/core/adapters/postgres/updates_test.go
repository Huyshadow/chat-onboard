package postgres

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// addMembers makes users active members of conv with raw SQL (the trigger registers them).
func addMembers(t testing.TB, st fixture, conv int64, users ...string) {
	t.Helper()
	for _, u := range users {
		if _, err := st.pgx.Exec(context.Background(),
			`INSERT INTO conv_members (conv_id, user_id) VALUES ($1, $2)
			 ON CONFLICT (conv_id, user_id) DO UPDATE SET left_at = NULL`, conv, u); err != nil {
			t.Fatalf("add %s to %d: %v", u, conv, err)
		}
	}
}

// ptsOf reads a user's current pts (0 when the user has no row yet).
func ptsOf(t *testing.T, st fixture, user string) int64 {
	t.Helper()
	var n int64
	if err := st.pgx.QueryRow(context.Background(),
		`SELECT COALESCE((SELECT pts FROM user_pts WHERE user_id = $1), 0)`, user).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// updateRow is one user_updates row as the tests compare it.
type updateRow struct {
	User     string
	Pts      int64
	PtsCount int64
	Kind     string
	ServerID int64 // 0 for NULL
}

// updatesOf lists conv's user_updates rows ordered by (user, pts).
func updatesOf(t *testing.T, st fixture, conv int64) []updateRow {
	t.Helper()
	rows, err := st.pgx.Query(context.Background(),
		`SELECT user_id, pts, pts_count, kind, COALESCE(server_id, 0) FROM user_updates
		  WHERE conv_id = $1 ORDER BY user_id, pts`, conv)
	if err != nil {
		t.Fatal(err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (updateRow, error) {
		var u updateRow
		err := r.Scan(&u.User, &u.Pts, &u.PtsCount, &u.Kind, &u.ServerID)
		return u, err
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// ptsMsg is a message from alice's phone to conv at serverID.
func ptsMsg(conv, serverID int64, clientID string) chat.NewMessage {
	return chat.NewMessage{ConvID: conv, ServerID: serverID, Epoch: 1, Partition: conversation.PartitionOf(conv),
		SenderUser: "alice", SenderDevice: "phone", ClientMsgID: clientID, Body: "hi"}
}

// TestAppendWritesOnePtsPerMember: one message in a 3-member conversation gives every member the
// next pts (their previous + 1) with pts_count 1, and one kind='message' row each in user_updates.
func TestAppendWritesOnePtsPerMember(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7001, 7002)
	addMembers(t, st, 7001, "alice", "pts-bob", "pts-carol")
	// pts-bob already has updates elsewhere, so "previous + 1" is not just 1 for everyone.
	addMembers(t, st, 7002, "alice", "pts-bob")
	_, _, err := st.Append(ctx, ptsMsg(7002, 1, "pts-a1"))
	must(t, err)
	_, _, err = st.Append(ctx, ptsMsg(7002, 2, "pts-a2"))
	must(t, err)

	before := map[string]int64{}
	for _, u := range []string{"alice", "pts-bob", "pts-carol"} {
		before[u] = ptsOf(t, st, u)
	}
	if before["pts-bob"] != 2 || before["pts-carol"] != 0 {
		t.Fatalf("pts before = %v, want pts-bob 2 and pts-carol 0", before)
	}

	m, dup, err := st.Append(ctx, ptsMsg(7001, 1, "pts-b1"))
	must(t, err)
	if dup {
		t.Fatal("first append reported dup")
	}
	if len(m.Pts) != 3 {
		t.Fatalf("Pts = %v, want one entry per member (3)", m.Pts)
	}
	var want []updateRow
	for _, u := range []string{"alice", "pts-bob", "pts-carol"} {
		got := m.Pts[u]
		if got.Pts != before[u]+1 || got.PtsCount != 1 {
			t.Errorf("Pts[%s] = %+v, want {Pts: %d, PtsCount: 1}", u, got, before[u]+1)
		}
		if ptsOf(t, st, u) != before[u]+1 {
			t.Errorf("user_pts[%s] = %d, want %d", u, ptsOf(t, st, u), before[u]+1)
		}
		want = append(want, updateRow{User: u, Pts: before[u] + 1, PtsCount: 1, Kind: "message", ServerID: 1})
	}
	if got := updatesOf(t, st, 7001); !slices.Equal(got, want) {
		t.Fatalf("user_updates = %+v\nwant %+v", got, want)
	}
}

// TestAppendRecallWritesRecallKind: a recall is its own update kind, pointing at the recall row.
func TestAppendRecallWritesRecallKind(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7003)
	addMembers(t, st, 7003, "alice", "pts-bob")
	_, _, err := st.Append(ctx, ptsMsg(7003, 1, "pts-r1"))
	must(t, err)
	r := ptsMsg(7003, 2, "pts-r2")
	r.Body, r.Kind, r.RefSeq = "", proto.KindRecall, 1
	m, _, err := st.Append(ctx, r)
	must(t, err)
	if m.Pts["alice"] != (chat.UserPts{Pts: 2, PtsCount: 1}) || m.Pts["pts-bob"] != (chat.UserPts{Pts: 2, PtsCount: 1}) {
		t.Fatalf("recall Pts = %v, want pts 2 for both", m.Pts)
	}
	got := updatesOf(t, st, 7003)
	want := []updateRow{
		{"alice", 1, 1, "message", 1}, {"alice", 2, 1, "recall", 2},
		{"pts-bob", 1, 1, "message", 1}, {"pts-bob", 2, 1, "recall", 2},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("user_updates = %+v\nwant %+v", got, want)
	}
}

// TestAppendPtsSameTx: the update rows and the pts bump are in the message's transaction. A
// failure after appendUpdates (the injected beforeCommit hook) leaves no user_updates rows, no
// message, and every user_pts row as it was.
func TestAppendPtsSameTx(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7004)
	addMembers(t, st, 7004, "alice", "pts-bob", "pts-carol")
	_, _, err := st.Append(ctx, ptsMsg(7004, 1, "pts-t1"))
	must(t, err)
	before := map[string]int64{"alice": ptsOf(t, st, "alice"), "pts-bob": ptsOf(t, st, "pts-bob"), "pts-carol": ptsOf(t, st, "pts-carol")}
	rowsBefore := updatesOf(t, st, 7004)

	boom := errors.New("injected failure after appendUpdates")
	st.Messages.beforeCommit = func(context.Context, pgx.Tx) error { return boom }
	_, _, err = st.Append(ctx, ptsMsg(7004, 2, "pts-t2"))
	if !errors.Is(err, boom) {
		t.Fatalf("Append err = %v, want the injected failure", err)
	}
	st.Messages.beforeCommit = nil

	for u, p := range before {
		if got := ptsOf(t, st, u); got != p {
			t.Errorf("user_pts[%s] = %d after the failed append, want %d (unchanged)", u, got, p)
		}
	}
	if got := updatesOf(t, st, 7004); !slices.Equal(got, rowsBefore) {
		t.Fatalf("user_updates after the failed append = %+v, want %+v (no new rows)", got, rowsBefore)
	}
	if n := count(t, st, `SELECT count(*) FROM messages WHERE conv_id = 7004 AND server_id = 2`); n != 0 {
		t.Fatalf("message rows at server_id 2 = %d, want 0", n)
	}
}

// TestDuplicateReturnsOriginalPts: a retry of (sender, device, client_msg_id) gets dup=true and the
// same Pts map as the first ACK, and writes nothing new.
func TestDuplicateReturnsOriginalPts(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7005)
	addMembers(t, st, 7005, "alice", "pts-bob", "pts-carol")
	first, dup, err := st.Append(ctx, ptsMsg(7005, 1, "pts-d1"))
	must(t, err)
	if dup || len(first.Pts) != 3 {
		t.Fatalf("first = dup %v, Pts %v; want a new message with 3 pts", dup, first.Pts)
	}
	rows := updatesOf(t, st, 7005)
	ptsBefore := ptsOf(t, st, "pts-bob")

	again, dup, err := st.Append(ctx, ptsMsg(7005, 2, "pts-d1"))
	must(t, err)
	if !dup {
		t.Fatal("retry was not reported as a duplicate")
	}
	if again.ServerID != first.ServerID || len(again.Pts) != len(first.Pts) {
		t.Fatalf("retry = server_id %d Pts %v, want server_id %d Pts %v", again.ServerID, again.Pts, first.ServerID, first.Pts)
	}
	for u, p := range first.Pts {
		if again.Pts[u] != p {
			t.Errorf("retry Pts[%s] = %+v, want %+v", u, again.Pts[u], p)
		}
	}
	if got := updatesOf(t, st, 7005); !slices.Equal(got, rows) {
		t.Fatalf("user_updates after the retry = %+v, want %+v", got, rows)
	}
	if ptsOf(t, st, "pts-bob") != ptsBefore {
		t.Fatal("the retry moved pts")
	}
}

// TestAppendUpdatesRangePerUser: appendUpdates gives each user ONE range of count pts (spec F2b):
// pts_count = count and the returned Pts is the range end. Users are deduplicated.
func TestAppendUpdatesRangePerUser(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7006)
	tx, err := st.pgx.Begin(ctx)
	must(t, err)
	defer tx.Rollback(ctx)
	got, err := appendUpdates(ctx, tx, UpdateMessage, 7006, 5, []string{"pts-zed", "pts-amy", "pts-zed"}, 3, 0)
	must(t, err)
	must(t, tx.Commit(ctx))
	if len(got) != 2 || got["pts-amy"] != (chat.UserPts{Pts: 3, PtsCount: 3}) || got["pts-zed"] != (chat.UserPts{Pts: 3, PtsCount: 3}) {
		t.Fatalf("appendUpdates = %v, want pts 3 / count 3 for pts-amy and pts-zed", got)
	}
	want := []updateRow{{"pts-amy", 3, 3, "message", 5}, {"pts-zed", 3, 3, "message", 5}}
	if rows := updatesOf(t, st, 7006); !slices.Equal(rows, want) {
		t.Fatalf("user_updates = %+v, want %+v", rows, want)
	}
}

// TestUpdateKindCheck: only the v1 kinds are accepted; others' receipts are not in the log (F2a).
func TestUpdateKindCheck(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	for _, k := range []string{"message", "recall", "read", "conv", "member_add", "member_remove"} {
		_, err := st.pgx.Exec(ctx, `INSERT INTO user_updates (user_id, pts, pts_count, kind, conv_id) VALUES ('kind-check', $1, 1, $2, 1)`,
			len(k)*100+int(k[0]), k)
		if err != nil {
			t.Errorf("kind %q refused: %v", k, err)
		}
	}
	// receipts are not in the log (F2a), and since v10 neither are reactions.
	for _, k := range []string{"receipt", "react", "react_read"} {
		_, err := st.pgx.Exec(ctx, `INSERT INTO user_updates (user_id, pts, pts_count, kind, conv_id) VALUES ('kind-check', 1, 1, $1, 1)`, k)
		wantPgCode(t, err, "23514")
	}
}

// TestUserPtsPrunedUpto: user_pts tracks how far its log was pruned (F6), starting at 0.
func TestUserPtsPrunedUpto(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7007)
	addMembers(t, st, 7007, "alice")
	_, _, err := st.Append(ctx, ptsMsg(7007, 1, "pts-p1"))
	must(t, err)
	var pruned int64
	must(t, st.pgx.QueryRow(ctx, `SELECT pruned_upto FROM user_pts WHERE user_id = 'alice'`).Scan(&pruned))
	if pruned != 0 {
		t.Fatalf("pruned_upto = %d, want 0", pruned)
	}
}

// TestGroupCap50: 50 active members is allowed; the 51st join fails with check_violation group_full.
func TestGroupCap50(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7008)
	fillConv(t, st, 7008, chat.MaxGroupMembers)
	if chat.MaxGroupMembers != 50 {
		t.Fatalf("MaxGroupMembers = %d, want 50", chat.MaxGroupMembers)
	}
	_, err := st.pgx.Exec(ctx, `INSERT INTO conv_members (conv_id, user_id) VALUES (7008, 'cap-extra')`)
	wantGroupFull(t, err)
	if n := count(t, st, `SELECT count(*) FROM conv_members WHERE conv_id = 7008`); n != 50 {
		t.Fatalf("members after the refused join = %d, want 50", n)
	}
}

// TestAddMemberGroupFull (RF5, v1/1 review M4): the 51st AddMember is refused with the domain's
// ErrGroupFull (a clear refusal, not a raw Postgres error a caller would read as "retry"), and
// nothing is written: no member row, no member_add update.
func TestAddMemberGroupFull(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7013)
	fillConv(t, st, 7013, chat.MaxGroupMembers)
	before := len(updatesOf(t, st, 7013))
	_, err := st.AddMember(ctx, 7013, "cap-51st")
	if !errors.Is(err, chat.ErrGroupFull) {
		t.Fatalf("51st AddMember err = %v, want chat.ErrGroupFull", err)
	}
	if n := count(t, st, `SELECT count(*) FROM conv_members WHERE conv_id = 7013`); n != 50 {
		t.Fatalf("members after the refused add = %d, want 50", n)
	}
	if after := len(updatesOf(t, st, 7013)); after != before {
		t.Fatalf("member_add updates written for a refused add: %d → %d", before, after)
	}
}

// TestCreateConversationWritesConvUpdates (G1): a new conversation gives each member one 'conv'
// update; opening an existing direct chat writes nothing.
func TestCreateConversationWritesConvUpdates(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	w := word(t)
	ann, ben, cy := account(t, st, "ann"+w, "Ann"), account(t, st, "ben"+w, "Ben"), account(t, st, "cy"+w, "Cy")
	got, err := st.CreateConversation(ctx, NewConversation{Creator: ann, Kind: "group", Title: "pts", Members: []string{ben, cy}})
	must(t, err)
	cleanupConvs(t, st, got.ConvID)
	rows := updatesOf(t, st, got.ConvID)
	if len(rows) != 3 {
		t.Fatalf("conv updates = %+v, want one per member (3)", rows)
	}
	for _, r := range rows {
		if r.Kind != "conv" || r.PtsCount != 1 || r.ServerID != 0 || r.Pts != got.Pts[r.User].Pts {
			t.Errorf("row %+v, want kind conv, count 1, no server_id, pts %d", r, got.Pts[r.User].Pts)
		}
	}
	d, err := st.CreateConversation(ctx, NewConversation{Creator: ann, Kind: "direct", Members: []string{ben}})
	must(t, err)
	cleanupConvs(t, st, d.ConvID)
	if n := len(updatesOf(t, st, d.ConvID)); n != 2 {
		t.Fatalf("new direct chat: %d updates, want 2", n)
	}
	again, err := st.CreateConversation(ctx, NewConversation{Creator: ben, Kind: "direct", Members: []string{ann}})
	must(t, err)
	if again.Created || again.ConvID != d.ConvID || len(updatesOf(t, st, d.ConvID)) != 2 {
		t.Fatalf("reopening the direct chat wrote updates or made a new one: %+v", again)
	}
}

// TestAddMemberWritesMemberAdd (G1): every active member, the new one included, gets a member_add
// update at the join point (the conversation's last server_id). Adding an active member is a no-op.
func TestAddMemberWritesMemberAdd(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7009)
	addMembers(t, st, 7009, "alice", "pts-bob")
	_, _, err := st.Append(ctx, ptsMsg(7009, 1, "pts-ma1"))
	must(t, err)
	pts, err := st.AddMember(ctx, 7009, "pts-carol")
	must(t, err)
	want := map[string]chat.UserPts{"alice": {Pts: 2, PtsCount: 1}, "pts-bob": {Pts: 2, PtsCount: 1}, "pts-carol": {Pts: 1, PtsCount: 1}}
	if len(pts) != 3 || pts["alice"] != want["alice"] || pts["pts-bob"] != want["pts-bob"] || pts["pts-carol"] != want["pts-carol"] {
		t.Fatalf("AddMember pts = %v, want %v", pts, want)
	}
	var adds []updateRow
	for _, r := range updatesOf(t, st, 7009) {
		if r.Kind == "member_add" {
			adds = append(adds, r)
		}
	}
	wantRows := []updateRow{{"alice", 2, 1, "member_add", 1}, {"pts-bob", 2, 1, "member_add", 1}, {"pts-carol", 1, 1, "member_add", 1}}
	if !slices.Equal(adds, wantRows) {
		t.Fatalf("member_add rows = %+v, want %+v", adds, wantRows)
	}
	again, err := st.AddMember(ctx, 7009, "pts-carol")
	must(t, err)
	if len(again) != 0 || len(updatesOf(t, st, 7009)) != 5 {
		t.Fatalf("re-adding an active member wrote updates: %v", again)
	}
	if ok, _ := st.IsMember(ctx, 7009, "pts-carol"); !ok {
		t.Fatal("pts-carol is not a member after AddMember")
	}
}

// TestRemoveMemberWritesMemberRemove (G1): the removed user and every remaining member get a
// member_remove update; the removed user loses access. Removing a non-member is a no-op.
func TestRemoveMemberWritesMemberRemove(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7010)
	addMembers(t, st, 7010, "alice", "pts-bob", "pts-carol")
	pts, err := st.RemoveMember(ctx, 7010, "pts-carol")
	must(t, err)
	if len(pts) != 3 || pts["pts-carol"] != (chat.UserPts{Pts: ptsOf(t, st, "pts-carol"), PtsCount: 1}) {
		t.Fatalf("RemoveMember pts = %v, want all three members incl. pts-carol", pts)
	}
	for _, r := range updatesOf(t, st, 7010) {
		if r.Kind != "member_remove" || r.ServerID != 0 {
			t.Errorf("row %+v, want member_remove with no server_id (no messages yet)", r)
		}
	}
	if ok, _ := st.IsMember(ctx, 7010, "pts-carol"); ok {
		t.Fatal("pts-carol still a member")
	}
	again, err := st.RemoveMember(ctx, 7010, "pts-carol")
	must(t, err)
	if len(again) != 0 || len(updatesOf(t, st, 7010)) != 3 {
		t.Fatalf("removing a non-member wrote updates: %v", again)
	}
}

// TestNoDeadlockMixedTx (F2c): 20 goroutines send, recall, react, read and add/remove members on
// conversations whose members overlap, so their user_pts sets intersect in every combination.
// With user_pts locked last and sorted, all of it finishes with no deadlock (40P01) and no error.
// There is no Sequencer mutex here, so the database's own locks are all that orders the writers.
func TestNoDeadlockMixedTx(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	convs := []int64{7101, 7102, 7103, 7104}
	resetConvs(t, st, convs...)
	users := []string{"dl-a", "dl-b", "dl-c", "dl-d", "dl-e", "dl-f"}
	members := map[int64][]string{
		7101: {"dl-a", "dl-b", "dl-c", "dl-d"},
		7102: {"dl-c", "dl-d", "dl-e", "dl-f"},
		7103: {"dl-a", "dl-c", "dl-e"},
		7104: {"dl-b", "dl-d", "dl-f", "dl-a"},
	}
	for c, ms := range members {
		addMembers(t, st, c, ms...)
	}
	frames := NewFrames(st.Pool)
	next := map[int64]*atomic.Int64{}
	for _, c := range convs {
		next[c] = &atomic.Int64{}
	}

	const workers, rounds = 20, 15
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	errs := make(chan error, workers*rounds*4)
	start := make(chan struct{})
	for w := range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			for r := range rounds {
				conv := convs[(w+r)%len(convs)]
				ms := members[conv]
				sender := ms[(w+r)%len(ms)]
				sid := next[conv].Add(1)
				m := chat.NewMessage{ConvID: conv, ServerID: sid, Epoch: 1, Partition: conversation.PartitionOf(conv),
					SenderUser: sender, SenderDevice: "pc", ClientMsgID: fmt.Sprintf("dl-%d-%d", w, r), Body: "x"}
				if _, _, err := st.Append(ctx, m); err != nil {
					errs <- fmt.Errorf("send w%d r%d: %w", w, r, err)
					continue
				}
				switch r % 3 {
				case 0: // recall what was just sent
					rc := m
					rc.ServerID, rc.ClientMsgID, rc.Body, rc.Kind, rc.RefSeq = next[conv].Add(1), m.ClientMsgID+"-rc", "", proto.KindRecall, sid
					if _, _, err := st.Append(ctx, rc); err != nil && !errors.Is(err, chat.ErrNotAllowed) {
						errs <- fmt.Errorf("recall w%d r%d: %w", w, r, err)
					}
				case 1: // a react batch (member read, per-user advisory lock, react_ops rows, no message lock) and my own READ
					who := ms[(w+r+1)%len(ms)]
					if _, err := frames.ApplyMessage(ctx, reaction.Actor{User: who, Device: "pc"}, conv, sid, []reaction.Item{
						{ClientReactID: fmt.Sprintf("dl-op-%d-%d", w, r), ServerID: sid, ReactKey: "like", Op: reaction.OpAdd},
						{ClientReactID: fmt.Sprintf("dl-op2-%d-%d", w, r), ServerID: sid, ReactKey: "heart", Op: reaction.OpAdd},
					}); err != nil {
						errs <- fmt.Errorf("react w%d r%d: %w", w, r, err)
					}
					if _, _, err := st.AppendRead(ctx, who, conv, sid, time.Now()); err != nil {
						errs <- fmt.Errorf("read w%d r%d: %w", w, r, err)
					}
				case 2: // a membership change touching another overlap set
					extra := users[(w+r)%len(users)]
					var err error
					if w%2 == 0 {
						_, err = st.AddMember(ctx, conv, extra)
					} else if !slices.Contains(ms, extra) {
						_, err = st.RemoveMember(ctx, conv, extra)
					}
					if err != nil {
						errs <- fmt.Errorf("membership w%d r%d: %w", w, r, err)
					}
				}
				// my READ (v1/3): the conv_members row, then user_pts last, like every writer above
				if _, _, err := st.AppendRead(ctx, ms[(w+r+2)%len(ms)], conv, sid, time.Now()); err != nil {
					errs <- fmt.Errorf("read w%d r%d: %w", w, r, err)
				}
			}
		}()
	}
	close(start)
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("mixed transactions did not finish within 60 s: deadlock or lock convoy")
	}
	close(errs)
	for err := range errs {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "40P01" {
			t.Errorf("deadlock: %v", err)
		} else {
			t.Errorf("unexpected error: %v", err)
		}
	}
	// Every user's log is gapless: pts_count rows add up to user_pts.pts (one per update here).
	for _, u := range users {
		var sum, n int64
		must(t, st.pgx.QueryRow(ctx, `SELECT COALESCE(sum(pts_count), 0), count(*) FROM user_updates WHERE user_id = $1`, u).Scan(&sum, &n))
		if p := ptsOf(t, st, u); sum != p || n != p {
			t.Errorf("%s: pts %d but %d updates summing to %d: the log has a gap or a double", u, p, n, sum)
		}
	}
}

// holdAppend starts an Append of msg that pauses right after it has read conv's members (the
// afterMembers hook) and returns: held closes once it is paused, release lets it finish, and done
// receives its error. The pause is where a membership change used to slip between "who gets M"
// and M's commit (fix round 1).
func holdAppend(t *testing.T, st fixture, m chat.NewMessage) (held <-chan struct{}, release func(), done <-chan error) {
	t.Helper()
	h, r, d := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	var once sync.Once
	st.Messages.afterMembers = func(context.Context, pgx.Tx) error {
		close(h)
		select {
		case <-r:
		case <-time.After(10 * time.Second):
		}
		return nil
	}
	t.Cleanup(func() { st.Messages.afterMembers = nil })
	go func() { _, _, err := st.Append(context.Background(), m); d <- err }()
	return h, func() { once.Do(func() { close(r) }) }, d
}

// runWhileHeld runs change while an Append is paused after reading members, gives change 300 ms
// to finish on its own (it must not need the paused Append to), then releases the Append and waits
// for both.
func runWhileHeld(t *testing.T, st fixture, m chat.NewMessage, change func() error) {
	t.Helper()
	held, release, appended := holdAppend(t, st, m)
	select {
	case <-held:
	case <-time.After(5 * time.Second):
		t.Fatal("Append never reached the member read")
	}
	changed := make(chan error, 1)
	go func() { changed <- change() }()
	select {
	case err := <-changed: // finished while the Append was in flight
		t.Log("the membership change committed while the Append was in flight")
		release()
		must(t, err)
		must(t, <-appended)
	case <-time.After(300 * time.Millisecond): // waiting for the in-flight Append
		t.Log("the membership change waited for the in-flight Append")
		var blocked []string
		if rows, err := st.pgx.Query(context.Background(), `SELECT left(regexp_replace(query, '\s+', ' ', 'g'), 120)
			FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0`); err == nil {
			blocked, _ = pgx.CollectRows(rows, pgx.RowTo[string])
		}
		t.Logf("blocked statements: %q", blocked)
		release()
		must(t, <-appended)
		must(t, <-changed)
	}
}

// TestAddMemberDuringSend: a member added while message M is in flight either gets M's update or
// joins at a point that covers M (member_add.server_id >= M), never neither.
func TestAddMemberDuringSend(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7011)
	addMembers(t, st, 7011, "alice", "pts-bob")
	_, _, err := st.Append(ctx, ptsMsg(7011, 1, "pts-race-a1"))
	must(t, err)
	runWhileHeld(t, st, ptsMsg(7011, 2, "pts-race-a2"), func() error {
		_, err := st.AddMember(ctx, 7011, "pts-dan")
		return err
	})
	var gotM, joinAt int64
	for _, r := range updatesOf(t, st, 7011) {
		if r.User != "pts-dan" {
			continue
		}
		if r.Kind == "message" && r.ServerID == 2 {
			gotM = 1
		}
		if r.Kind == "member_add" {
			joinAt = r.ServerID
		}
	}
	if gotM == 0 && joinAt < 2 {
		t.Fatalf("pts-dan joined at server_id %d and has no update for M (2): M is lost to them", joinAt)
	}
}

// TestRemoveMemberDuringSend: a member removed while message M is in flight never gets M after
// their member_remove: either M is not in their log, or it comes before the member_remove.
func TestRemoveMemberDuringSend(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7012)
	addMembers(t, st, 7012, "alice", "pts-bob", "pts-carol")
	runWhileHeld(t, st, ptsMsg(7012, 1, "pts-race-r1"), func() error {
		_, err := st.RemoveMember(ctx, 7012, "pts-carol")
		return err
	})
	var mAt, removedAt int64
	for _, r := range updatesOf(t, st, 7012) {
		if r.User != "pts-carol" {
			continue
		}
		switch r.Kind {
		case "message":
			mAt = r.Pts
		case "member_remove":
			removedAt = r.Pts
		}
	}
	if removedAt == 0 {
		t.Fatal("pts-carol has no member_remove update")
	}
	if mAt > removedAt {
		t.Fatalf("pts-carol got M at pts %d, after their member_remove at pts %d", mAt, removedAt)
	}
}

// TestRemovedMemberGetsNoPushAfterRemove (spec §10 G1): once pts-carol is removed, nothing a
// member does in the conversation (send, react, recall, read) writes to her log or lists her as
// a recipient (so the core pushes her nothing), and her getDifference ends at the member_remove.
func TestRemovedMemberGetsNoPushAfterRemove(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7013)
	addMembers(t, st, 7013, "alice", "pts-bob", "pts-carol")
	m1, _, err := st.Append(ctx, ptsMsg(7013, 1, "g1-m1"))
	must(t, err)
	before, err := st.RemoveMember(ctx, 7013, "pts-carol")
	must(t, err)
	carolPts := before["pts-carol"].Pts

	m2, _, err := st.Append(ctx, ptsMsg(7013, 2, "g1-m2"))
	must(t, err)
	if _, ok := m2.Pts["pts-carol"]; ok {
		t.Fatalf("message after remove lists pts-carol as a recipient: %v", m2.Pts)
	}
	rc := ptsMsg(7013, 3, "g1-rc")
	rc.Body, rc.Kind, rc.RefSeq = "", proto.KindRecall, m1.ServerID
	if got, _, err := st.Append(ctx, rc); err != nil {
		t.Fatal(err)
	} else if _, ok := got.Pts["pts-carol"]; ok {
		t.Fatalf("recall after remove lists pts-carol as a recipient: %v", got.Pts)
	}
	res, err := NewFrames(st.Pool).ApplyMessage(ctx, reaction.Actor{User: "pts-bob", Device: "pc"}, 7013, m2.ServerID,
		[]reaction.Item{{ClientReactID: "g1-op", ServerID: m2.ServerID, ReactKey: "like", Op: reaction.OpAdd}})
	must(t, err)
	if len(res.Ops) != 1 || res.Ops[0].Status != reaction.StatusOK || res.Signal == nil {
		t.Fatalf("react after remove = %+v, want ok", res)
	}
	if _, _, err := st.AppendRead(ctx, "alice", 7013, m2.ServerID, time.Now()); err != nil {
		t.Fatal(err)
	}
	// Her own READ is refused too: a removed member changes nothing.
	if moved, _, err := st.AppendRead(ctx, "pts-carol", 7013, m2.ServerID, time.Now()); err != nil || moved {
		t.Fatalf("READ by the removed member: moved=%v err=%v, want no change", moved, err)
	}
	if members, err := st.Members(ctx, 7013); err != nil || slices.Contains(members, "pts-carol") {
		t.Fatalf("Members = %v err=%v, want no pts-carol", members, err)
	}

	for _, r := range updatesOf(t, st, 7013) {
		if r.User == "pts-carol" && r.Pts > carolPts {
			t.Errorf("pts-carol has %+v after her member_remove (pts %d)", r, carolPts)
		}
	}
	if p := ptsOf(t, st, "pts-carol"); p != carolPts {
		t.Fatalf("pts-carol pts = %d, want %d (her member_remove)", p, carolPts)
	}
	page, err := st.Difference(ctx, "pts-carol", carolPts, 100)
	must(t, err)
	if len(page.Updates) != 0 || page.TooFar != nil {
		t.Fatalf("getDifference after her member_remove = %+v, want nothing", page)
	}
	if bob, err := st.Difference(ctx, "pts-bob", 0, 100); err != nil || bob.TooFar == nil {
		t.Fatalf("pts-bob snapshot err=%v page=%+v", err, bob)
	}
}

// TestOutboxRedeliveryRange (spec §10 G8 with F2b): a batch of 3 is one range row per member, yet
// the sweeper re-reads each message's OWN pts (end−2..end, count 1), the same as the batch's
// answer, so every redelivery is dropped by pts where it was already seen.
func TestOutboxRedeliveryRange(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	st.SkipNotify = true
	items, err := st.AppendBatch(ctx, []chat.NewMessage{msg(1, 1, "rr-1"), msg(2, 1, "rr-2"), msg(3, 1, "rr-3")})
	must(t, err)
	claimed := map[int64]chat.Message{}
	if _, err := st.ClaimStale(ctx, 0, 10, func(m chat.Message) error { claimed[m.ServerID] = m; return nil }); err != nil {
		t.Fatal(err)
	}
	if len(claimed) != 3 {
		t.Fatalf("claimed %d messages, want 3", len(claimed))
	}
	for _, it := range items {
		c := claimed[it.Msg.ServerID]
		if len(it.Msg.Pts) != 2 || !maps.Equal(c.Pts, it.Msg.Pts) {
			t.Fatalf("server_id %d: redelivered pts %v, want the batch's %v (2 members)", it.Msg.ServerID, c.Pts, it.Msg.Pts)
		}
		for u, p := range c.Pts {
			if p.PtsCount != 1 {
				t.Fatalf("server_id %d pts of %s = %+v, want count 1", it.Msg.ServerID, u, p)
			}
		}
	}
}
