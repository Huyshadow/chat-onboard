package postgres

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Update kinds of the per-user log (user_updates.kind; spec §6.1, §10 F2a and G1). Others'
// DELIVERED/READ receipts are deliberately not a kind: they are best-effort watermarks.
const (
	UpdateMessage      = chat.UpdateMessage
	UpdateRecall       = chat.UpdateRecall
	UpdateRead         = chat.UpdateRead      // my own READ, so my other devices see it (v1/3)
	UpdateReact        = "react"              // v1/4: one per applied tap per member, at its rev
	UpdateReactRead    = chat.UpdateReactRead // v1/5: my own REACT_READ, in my log only, at the rev I saw
	UpdateConv         = "conv"
	UpdateMemberAdd    = "member_add"
	UpdateMemberRemove = "member_remove"
)

// updateKindOf is the log kind a message write takes: a recall is its own kind (spec §8.9).
func updateKindOf(messageKind string) string { return chat.UpdateKindOf(messageKind) }

// appendUpdates writes one update of kind to the log of every user in users (deduplicated), in
// tx, and returns where each landed. Each user takes ONE range of count pts (spec §10 F2b): a
// batch of n messages passes count = n, so pts_count = n and the returned Pts is the range END.
// serverID 0 is stored as NULL (a write with no message, like conv); rev 0 is stored as NULL too
// (only a `react` update has a rev: the message's reaction_revision it was written at, v1/4).
// No users: nothing happens.
//
// Lock order (spec §10 F2c), the same for every writer, so no two transactions wait on each other
// in a cycle:
//
//	sequencer mutex (in memory, per conversation)
//	  -> content rows (message / receipt / reaction rows, partition_epoch, react_ops, outbox, ...)
//	  -> the conversations row (FOR SHARE by a send, FOR UPDATE by a membership change), held from
//	     the member read to COMMIT so membership can't change between "who gets it" and COMMIT
//	  -> user_pts rows, sorted by user_id, taken LAST, just before COMMIT.
//
// Callers therefore call appendUpdates as their last statement before COMMIT, and never touch a
// content row after it. The user_pts locks are also the hottest (one user is in many
// conversations), so taking them last keeps them held for the shortest time.
//
// Inside, missing user_pts rows are inserted first, in sorted order (ON CONFLICT DO NOTHING; a
// concurrent insert of the same row makes the second writer wait for the first, in that same
// order), then every row is locked with SELECT ... ORDER BY user_id FOR UPDATE, and only then
// bumped. The UPDATE alone would lock rows in whatever order the plan visits them.
func appendUpdates(ctx context.Context, tx pgx.Tx, kind string, conv, serverID int64, users []string, count int, rev int64) (map[string]chat.UserPts, error) {
	users = slices.Clone(users)
	slices.Sort(users)
	users = slices.Compact(users)
	out := make(map[string]chat.UserPts, len(users))
	if len(users) == 0 {
		return out, nil
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO user_pts (user_id) SELECT u FROM unnest($1::text[]) AS u ORDER BY u ON CONFLICT DO NOTHING`,
		users); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx,
		`SELECT user_id FROM user_pts WHERE user_id = ANY ($1) ORDER BY user_id FOR UPDATE`, users); err != nil {
		return nil, err
	}
	var sid any // NULL when the write has no message
	if serverID > 0 {
		sid = serverID
	}
	var revArg any // NULL unless this is a react update
	if rev > 0 {
		revArg = rev
	}
	rows, err := tx.Query(ctx, `
		WITH bumped AS (
		    UPDATE user_pts SET pts = pts + $2 WHERE user_id = ANY ($1) RETURNING user_id, pts
		)
		INSERT INTO user_updates (user_id, pts, pts_count, kind, conv_id, server_id, rev)
		SELECT user_id, pts, $2, $3, $4, $5, $6 FROM bumped
		RETURNING user_id, pts`,
		users, count, kind, conv, sid, revArg)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var u string
		var p int64
		if err := rows.Scan(&u, &p); err != nil {
			return nil, err
		}
		out[u] = chat.UserPts{Pts: p, PtsCount: int64(count)}
	}
	return out, rows.Err()
}

// rangeCovers is the SQL test "row u's range holds the message at server_id sid" (spec §10 F2b):
// a row of pts_count n at server_id end covers the n messages (end − n, end], one pts each. The
// extra `u.server_id < sid + MaxBatch` bound adds nothing to the answer (no range is longer than
// a batch) but lets the (conv_id, server_id, kind) index scan a short span instead of every
// later row of the conversation.
const rangeCovers = `u.server_id >= %[1]s AND u.server_id < %[1]s + %[2]d AND u.server_id - u.pts_count < %[1]s`

// ptsOfMessage is where the message at sid sits inside a range row: one pts, count 1.
func ptsOfMessage(rowPts, rowServerID, sid int64) chat.UserPts {
	return chat.UserPts{Pts: rowPts - (rowServerID - sid), PtsCount: 1}
}

// writtenUpdates (in a duplicate SEND's tx) reads back the per-user pts one message left in the
// log: the row of (conv_id, kind) whose range covers its server_id, narrowed to this message's own
// pts (count 1). A duplicate SEND returns them, so the retry's ACK carries the same pts as the
// first, also for one message of a batch. Rows already pruned are simply missing.
//
// rev > 0 names one react update instead (v1/4): the rows of (conv_id, server_id, kind, rev), one
// per member, pts_count 1 each. A resent react id gets its ORIGINAL pts back this way.
func writtenUpdates(ctx context.Context, tx querier, kind string, conv, serverID, rev int64) (map[string]chat.UserPts, error) {
	if rev > 0 {
		rows, err := tx.Query(ctx,
			`SELECT user_id, pts FROM user_updates WHERE conv_id = $1 AND server_id = $2 AND kind = $3 AND rev = $4`,
			conv, serverID, kind, rev)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		out := map[string]chat.UserPts{}
		for rows.Next() {
			var u string
			var pts int64
			if err := rows.Scan(&u, &pts); err != nil {
				return nil, err
			}
			out[u] = chat.UserPts{Pts: pts, PtsCount: 1}
		}
		return out, rows.Err()
	}
	rows, err := tx.Query(ctx,
		`SELECT u.user_id, u.pts, u.server_id FROM user_updates u
		  WHERE u.conv_id = $1 AND u.kind = $3 AND `+fmt.Sprintf(rangeCovers, "$2::bigint", chat.MaxBatch),
		conv, serverID, kind)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]chat.UserPts{}
	for rows.Next() {
		var u string
		var pts, end int64
		if err := rows.Scan(&u, &pts, &end); err != nil {
			return nil, err
		}
		out[u] = ptsOfMessage(pts, end, serverID)
	}
	return out, rows.Err()
}

// updateKey names one write in the log: every member's row of it shares (conv_id, server_id, kind,
// rev). rev is 0 for a message or recall (found through its range) and the reaction_revision for a
// react update.
type updateKey struct {
	conv, serverID int64
	kind           string
	rev            int64
}

// countUpdates, when a test sets it, is called once per writtenUpdatesMany query.
var countUpdates func()

// writtenUpdatesMany is writtenUpdates for many writes in ONE query (the outbox sweeper reads a
// whole claimed batch at once). A write whose rows were pruned is absent from the answer.
func writtenUpdatesMany(ctx context.Context, q querier, keys []updateKey) (map[updateKey]map[string]chat.UserPts, error) {
	out := map[updateKey]map[string]chat.UserPts{}
	if len(keys) == 0 {
		return out, nil
	}
	if countUpdates != nil {
		countUpdates()
	}
	convs, ids, kinds, revs := make([]int64, len(keys)), make([]int64, len(keys)), make([]string, len(keys)), make([]int64, len(keys))
	for i, k := range keys {
		convs[i], ids[i], kinds[i], revs[i] = k.conv, k.serverID, k.kind, k.rev
	}
	rows, err := q.Query(ctx,
		`SELECT k.conv_id, k.server_id, k.kind, k.rev, u.user_id, u.pts, u.server_id
		   FROM unnest($1::bigint[], $2::bigint[], $3::text[], $4::bigint[]) AS k(conv_id, server_id, kind, rev)
		   JOIN user_updates u ON u.conv_id = k.conv_id AND u.kind = k.kind
		        AND (CASE WHEN k.rev > 0 THEN u.server_id = k.server_id AND u.rev = k.rev
		                  ELSE `+fmt.Sprintf(rangeCovers, "k.server_id", chat.MaxBatch)+` END)`,
		convs, ids, kinds, revs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var k updateKey
		var user string
		var pts, end int64
		if err := rows.Scan(&k.conv, &k.serverID, &k.kind, &k.rev, &user, &pts, &end); err != nil {
			return nil, err
		}
		if out[k] == nil {
			out[k] = map[string]chat.UserPts{}
		}
		if k.rev > 0 {
			out[k][user] = chat.UserPts{Pts: pts, PtsCount: 1}
		} else {
			out[k][user] = ptsOfMessage(pts, end, k.serverID)
		}
	}
	return out, rows.Err()
}

// activeMembers lists conv's active members inside tx: the users a write to conv must reach.
func activeMembers(ctx context.Context, tx pgx.Tx, conv int64) ([]string, error) {
	rows, err := tx.Query(ctx, `SELECT user_id FROM conv_members WHERE conv_id = $1 AND left_at IS NULL`, conv)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// lastServerID is conv's highest server_id so far (0 if none): the join/leave point a membership
// update records (spec §10 G1: a new member's history starts at the join server_id).
func lastServerID(ctx context.Context, tx pgx.Tx, conv int64) (int64, error) {
	var n int64
	err := tx.QueryRow(ctx, `SELECT COALESCE(max(server_id), 0) FROM messages WHERE conv_id = $1`, conv).Scan(&n)
	return n, err
}

// AddMember makes user an active member of conv (a new row, or a re-join of someone who left)
// and writes a member_add update to every active member, the new one included (spec §10 G1), in
// the same transaction. The conv_members_admit trigger registers the user and enforces the
// 50-member cap (check_violation 'group_full'). Adding someone who is already active changes
// nothing and returns an empty map.
//
// Lock order: the admit trigger takes the conversations row FOR UPDATE (after its counter insert),
// so a join waits for every in-flight send in conv (Append holds the row FOR SHARE) and the
// lastServerID it records covers them; then user_pts last.
func (p *Pool) AddMember(ctx context.Context, conv int64, user string) (map[string]chat.UserPts, error) {
	tx, err := p.pgx.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, `
		INSERT INTO conv_members (conv_id, user_id) VALUES ($1, $2)
		ON CONFLICT (conv_id, user_id) DO UPDATE SET left_at = NULL, joined_at = now()
		 WHERE conv_members.left_at IS NOT NULL`, conv, user)
	if isGroupFull(err) {
		return nil, fmt.Errorf("add %s to conv %d: %w", user, conv, chat.ErrGroupFull)
	}
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return map[string]chat.UserPts{}, tx.Commit(ctx)
	}
	pts, err := membershipUpdates(ctx, tx, UpdateMemberAdd, conv, "")
	if err != nil {
		return nil, err
	}
	return pts, tx.Commit(ctx)
}

// isGroupFull reports the conv_members_admit trigger's cap refusal: check_violation (23514) with
// message 'group_full'.
func isGroupFull(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23514" && pgErr.Message == "group_full"
}

// RemoveMember makes user leave conv (left_at is set; the row and their reactions stay) and
// writes a member_remove update to the removed user and every remaining member (spec §10 G1), in
// the same transaction, so the removed user's devices learn they were removed. Removing someone
// who is not an active member changes nothing and returns an empty map.
//
// There is no remove path in the API yet (members leave only through raw SQL in tests and tools);
// this is the write path the future "leave / kick" call uses.
func (p *Pool) RemoveMember(ctx context.Context, conv int64, user string) (map[string]chat.UserPts, error) {
	tx, err := p.pgx.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	// The admit trigger skips its lock on a leave, so take the conversation row here: the leave
	// then waits for in-flight sends (Append holds it FOR SHARE), and a later send's member read
	// no longer sees the leaver. Lock order: conversations row -> member row -> user_pts last.
	if _, err := tx.Exec(ctx, `SELECT 1 FROM conversations WHERE conv_id = $1 FOR UPDATE`, conv); err != nil {
		return nil, err
	}
	tag, err := tx.Exec(ctx,
		`UPDATE conv_members SET left_at = now() WHERE conv_id = $1 AND user_id = $2 AND left_at IS NULL`, conv, user)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return map[string]chat.UserPts{}, tx.Commit(ctx)
	}
	pts, err := membershipUpdates(ctx, tx, UpdateMemberRemove, conv, user)
	if err != nil {
		return nil, err
	}
	return pts, tx.Commit(ctx)
}

// membershipUpdates writes kind to conv's active members plus extra (the removed user), at the
// conversation's current last server_id.
func membershipUpdates(ctx context.Context, tx pgx.Tx, kind string, conv int64, extra string) (map[string]chat.UserPts, error) {
	users, err := activeMembers(ctx, tx, conv)
	if err != nil {
		return nil, err
	}
	if extra != "" {
		users = append(users, extra)
	}
	at, err := lastServerID(ctx, tx, conv)
	if err != nil {
		return nil, err
	}
	return appendUpdates(ctx, tx, kind, conv, at, users, 1, 0)
}

// Difference reads one getDifference page of user's update log (v1, spec §6.1, §10 F5/F6), all
// in ONE read-only REPEATABLE READ transaction, so the pts, pruned_upto, the log rows and the
// joined state are one snapshot: a prune or a write committing halfway can't leave a hole or a
// pts that doesn't match the rows.
//
//   - pts 0 (a new device), pts below pruned_upto, or pts ABOVE the current pts (the server lost
//     state, e.g. a DB wipe: its log can't answer for pts it never had): the too-far snapshot. Its Pts is the current
//     pts and Convs every conversation user is an active member of, with its last server_id and
//     user's read cursor (conv_members.read_id, the durable copy the cursor flusher writes).
//   - otherwise: at most limit rows with pts above it, in pts order, More when there are more.
//     The log has no payload (F2d): message and recall rows are joined with their message row
//     (reactions and reaction_revision included, F8), conv and member rows with the conversation
//     as it is now (kind, title, active members).
//
// A user with no user_pts row has pts 0 and nothing pruned. So a fresh account always gets an
// empty too-far snapshot (Pts 0, no conversations) by design: pts 0 is too far, and any other pts
// is ahead of 0; the client starts from that empty snapshot.
func (p *Pool) Difference(ctx context.Context, user string, pts int64, limit int) (chat.DifferencePage, error) {
	tx, err := p.pgx.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return chat.DifferencePage{}, err
	}
	defer tx.Rollback(ctx)
	var cur, pruned int64
	err = tx.QueryRow(ctx, `SELECT pts, pruned_upto FROM user_pts WHERE user_id = $1`, user).Scan(&cur, &pruned)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return chat.DifferencePage{}, err
	}
	if pts == 0 || pts < pruned || pts > cur {
		heads, err := convHeads(ctx, tx, user)
		if err != nil {
			return chat.DifferencePage{}, err
		}
		return chat.DifferencePage{Pts: cur, TooFar: &chat.TooFar{Pts: cur, Convs: heads}}, tx.Commit(ctx)
	}
	rows, err := tx.Query(ctx, `
		SELECT pts, pts_count, kind, conv_id, COALESCE(server_id, 0), COALESCE(rev, 0) FROM user_updates
		 WHERE user_id = $1 AND pts > $2 ORDER BY pts LIMIT $3`, user, pts, limit+1)
	if err != nil {
		return chat.DifferencePage{}, err
	}
	ups, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (chat.Update, error) {
		var u chat.Update
		err := r.Scan(&u.Pts, &u.PtsCount, &u.Kind, &u.ConvID, &u.ServerID, &u.Rev)
		return u, err
	})
	if err != nil {
		return chat.DifferencePage{}, err
	}
	page := chat.DifferencePage{Pts: cur}
	if len(ups) > limit {
		ups, page.More = ups[:limit], true
	}
	// A SEND_BATCH range row becomes one update per message (Ruling R1), and the updates at or
	// below pts go: a page that stopped inside a range resumes at its next message.
	if ups = expandRanges(ups, pts); len(ups) > limit {
		ups, page.More = ups[:limit], true
	}
	if err := joinUpdates(ctx, tx, user, ups); err != nil {
		return chat.DifferencePage{}, err
	}
	page.Updates = ups
	return page, tx.Commit(ctx)
}

// expandRanges turns each message/recall row of pts_count n (a SEND_BATCH, spec §10 F2b) into its
// n messages: the one at server_id end − j has pts end − j, pts_count 1 (Ruling R1: the wire and
// the client keep one update per message). Updates at or below after (already applied by the
// caller) are dropped. Other kinds pass through as they are.
func expandRanges(ups []chat.Update, after int64) []chat.Update {
	out := make([]chat.Update, 0, len(ups))
	for _, u := range ups {
		if u.PtsCount <= 1 || (u.Kind != UpdateMessage && u.Kind != UpdateRecall) {
			out = append(out, u)
			continue
		}
		for j := u.PtsCount - 1; j >= 0; j-- {
			if u.Pts-j <= after {
				continue
			}
			out = append(out, chat.Update{Pts: u.Pts - j, PtsCount: 1, Kind: u.Kind, ConvID: u.ConvID, ServerID: u.ServerID - j})
		}
	}
	return out
}

// convHeads lists user's active conversations with their last server_id, user's read cursor and
// the last message's time (Unix ms; 0 for an empty conversation). The head is one index probe on
// the (conv_id, server_id) primary key per conversation.
func convHeads(ctx context.Context, tx pgx.Tx, user string) ([]chat.ConvHead, error) {
	rows, err := tx.Query(ctx, `
		SELECT m.conv_id,
		       COALESCE(h.server_id, 0),
		       m.read_id,
		       COALESCE((extract(epoch FROM h.created_at) * 1000)::bigint, 0)
		  FROM conv_members m
		  LEFT JOIN LATERAL (
		        SELECT x.server_id, x.created_at FROM messages x
		         WHERE x.conv_id = m.conv_id ORDER BY x.server_id DESC LIMIT 1) h ON true
		 WHERE m.user_id = $1 AND m.left_at IS NULL
		 ORDER BY m.conv_id`, user)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (chat.ConvHead, error) {
		var h chat.ConvHead
		err := r.Scan(&h.ConvID, &h.LastServerID, &h.ReadID, &h.LastTS)
		return h, err
	})
}

// joinUpdates fills each update's Message (message, recall), Conv (conv, member_add,
// member_remove), Read (read: user's current read_id and read_at in that conversation, F2d) or React
// (the message's full reaction set and the op that wrote it, see reactPayloads) from the current
// rows, a few queries at most for the whole page. A row that is gone leaves the field nil. A
// react_read (v1/5) needs no query: its server_id and rev are in the log row.
func joinUpdates(ctx context.Context, tx pgx.Tx, user string, ups []chat.Update) error {
	var mConvs, mIDs, cIDs, rIDs []int64
	var reacts []reactRef
	for _, u := range ups {
		switch u.Kind {
		case UpdateReact:
			reacts = append(reacts, reactRef{u.ConvID, u.ServerID, u.Rev})
		case UpdateMessage, UpdateRecall:
			mConvs, mIDs = append(mConvs, u.ConvID), append(mIDs, u.ServerID)
		case UpdateConv, UpdateMemberAdd, UpdateMemberRemove:
			cIDs = append(cIDs, u.ConvID)
		case UpdateRead:
			rIDs = append(rIDs, u.ConvID)
		}
	}
	type key struct{ conv, sid int64 }
	msgs := map[key]*chat.Message{}
	if len(mIDs) > 0 {
		got, err := queryFullMessages(ctx, tx,
			`WHERE (conv_id, server_id) IN (SELECT * FROM unnest($1::bigint[], $2::bigint[]))`, mConvs, mIDs)
		if err != nil {
			return err
		}
		for i := range got {
			msgs[key{got[i].ConvID, got[i].ServerID}] = &got[i]
		}
	}
	convs := map[int64]*chat.ConvInfo{}
	if len(cIDs) > 0 {
		got, err := convInfos(ctx, tx, cIDs)
		if err != nil {
			return err
		}
		for i := range got {
			convs[got[i].ConvID] = &got[i]
		}
	}
	reads, err := readInfos(ctx, tx, user, rIDs)
	if err != nil {
		return err
	}
	payloads, err := reactPayloads(ctx, tx, reacts)
	if err != nil {
		return err
	}
	for i := range ups {
		switch ups[i].Kind {
		case UpdateMessage, UpdateRecall:
			ups[i].Message = msgs[key{ups[i].ConvID, ups[i].ServerID}]
		case UpdateConv, UpdateMemberAdd, UpdateMemberRemove:
			ups[i].Conv = convs[ups[i].ConvID]
		case UpdateRead:
			ups[i].Read = reads[ups[i].ConvID]
		case UpdateReact:
			if p, ok := payloads[reactRef{ups[i].ConvID, ups[i].ServerID, ups[i].Rev}]; ok {
				ups[i].React = &p
			}
		case UpdateReactRead:
			ups[i].ReactRead = &chat.ReactReadInfo{ServerID: ups[i].ServerID, Rev: ups[i].Rev}
		}
	}
	return nil
}

// readInfos reads user's read_id and read_at (ms) in each of convs, keyed by conversation.
func readInfos(ctx context.Context, tx pgx.Tx, user string, convs []int64) (map[int64]*chat.ReadInfo, error) {
	out := map[int64]*chat.ReadInfo{}
	if len(convs) == 0 {
		return out, nil
	}
	rows, err := tx.Query(ctx, `
		SELECT conv_id, read_id, COALESCE(floor(extract(epoch FROM read_at) * 1000)::bigint, 0)
		  FROM conv_members WHERE user_id = $1 AND conv_id = ANY ($2)`, user, convs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var conv int64
		var r chat.ReadInfo
		if err := rows.Scan(&conv, &r.UpTo, &r.ReadAt); err != nil {
			return nil, err
		}
		out[conv] = &r
	}
	return out, rows.Err()
}

// AppendRead writes my READ (v1/3, spec §6.4, Ruling R3) in one transaction: user's
// conv_members.read_id is max-merged to upTo (delivered_id raised with it: a read implies
// delivered; read_at = at), and only if it moved, one `read` update at server_id upTo goes to
// user's OWN log, last (F2c: the content row, then user_pts). Others' logs get nothing (F2a).
// A READ at or below the stored read_id, or by someone who is not an active member, changes
// nothing: moved false and no pts.
func (p *Pool) AppendRead(ctx context.Context, user string, conv, upTo int64, at time.Time) (bool, chat.UserPts, error) {
	tx, err := p.pgx.Begin(ctx)
	if err != nil {
		return false, chat.UserPts{}, err
	}
	defer tx.Rollback(ctx)
	at = at.Truncate(time.Millisecond) // read_at travels in ms everywhere
	tag, err := tx.Exec(ctx, `
		UPDATE conv_members
		   SET read_id = $3, delivered_id = GREATEST(delivered_id, $3), read_at = GREATEST(read_at, $4)
		 WHERE conv_id = $1 AND user_id = $2 AND left_at IS NULL AND read_id < $3`, conv, user, upTo, at)
	if err != nil {
		return false, chat.UserPts{}, err
	}
	if tag.RowsAffected() == 0 {
		return false, chat.UserPts{}, tx.Commit(ctx)
	}
	pts, err := appendUpdates(ctx, tx, UpdateRead, conv, upTo, []string{user}, 1, 0)
	if err != nil {
		return false, chat.UserPts{}, err
	}
	if p.beforeReadCommit != nil {
		if err := p.beforeReadCommit(ctx, tx); err != nil {
			return false, chat.UserPts{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return false, chat.UserPts{}, err
	}
	return true, pts[user], nil
}

// convInfos reads conversations as they are now: kind, the group's own title, active members.
func convInfos(ctx context.Context, tx pgx.Tx, ids []int64) ([]chat.ConvInfo, error) {
	rows, err := tx.Query(ctx, `
		SELECT c.conv_id, c.kind, c.title,
		       COALESCE(array_agg(m.user_id ORDER BY m.user_id) FILTER (WHERE m.user_id IS NOT NULL), '{}')
		  FROM conversations c
		  LEFT JOIN conv_members m ON m.conv_id = c.conv_id AND m.left_at IS NULL
		 WHERE c.conv_id = ANY ($1)
		 GROUP BY c.conv_id`, ids)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (chat.ConvInfo, error) {
		var c chat.ConvInfo
		err := r.Scan(&c.ConvID, &c.Kind, &c.Title, &c.Members)
		return c, err
	})
}

// pruneUsersBatch is how many users one PruneUpdates round lists.
const pruneUsersBatch = 500

// PruneUpdates is the update-log retention (spec §8.4, §10 F6), run hourly by every core. For each
// user, the cutoff is the highest pts among their rows written before `before`; every row with
// pts <= cutoff is deleted and pruned_upto is raised to it, in one statement. Pruning by pts,
// never by created_at alone, keeps the log a gapless suffix: a row written late with a lower pts
// goes with the rest. A client at or above pruned_upto still reads a complete log; one below it
// gets the too-far snapshot. A quiet account whose rows are all old is pruned up to its current
// pts and stays NOT too far, because its pts equals pruned_upto.
//
// Each user is its own statement: it locks only that user's user_pts row (a writer may hold it a
// moment, appendUpdates takes it last), so it can never be part of a lock cycle. Returns how many
// rows were deleted.
func (p *Pool) PruneUpdates(ctx context.Context, before time.Time) (int64, error) {
	var total int64
	after := ""
	for {
		rows, err := p.pgx.Query(ctx,
			`SELECT user_id FROM user_pts WHERE user_id > $1 ORDER BY user_id LIMIT $2`, after, pruneUsersBatch)
		if err != nil {
			return total, err
		}
		users, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return total, err
		}
		for _, u := range users {
			tag, err := p.pgx.Exec(ctx, `
				WITH cut AS (
				    SELECT max(pts) AS c FROM user_updates WHERE user_id = $1 AND created_at < $2
				), raised AS (
				    UPDATE user_pts p SET pruned_upto = GREATEST(p.pruned_upto, cut.c) FROM cut
				     WHERE p.user_id = $1 AND cut.c IS NOT NULL
				    RETURNING p.pruned_upto
				)
				DELETE FROM user_updates WHERE user_id = $1 AND pts <= (SELECT pruned_upto FROM raised)`, u, before)
			if err != nil {
				return total, fmt.Errorf("prune updates of %s: %w", u, err)
			}
			total += tag.RowsAffected()
		}
		if len(users) < pruneUsersBatch || ctx.Err() != nil {
			return total, ctx.Err()
		}
		after = users[len(users)-1]
	}
}
