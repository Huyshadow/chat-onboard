package postgres

import (
	"context"
	"slices"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/jackc/pgx/v5"
)

// Update kinds of the per-user log (user_updates.kind; spec §6.1, §10 F2a and G1). Others'
// DELIVERED/READ receipts are deliberately not a kind: they are best-effort watermarks.
const (
	UpdateMessage      = "message"
	UpdateRecall       = "recall"
	UpdateRead         = "read"       // my own READ, so my other devices see it
	UpdateReact        = "react"      // written from v1/4 (reactions keep EVENT_SYNC until then)
	UpdateReactRead    = "react_read" // written from v1/4
	UpdateConv         = "conv"
	UpdateMemberAdd    = "member_add"
	UpdateMemberRemove = "member_remove"
)

// updateKindOf is the log kind a message write takes: a recall is its own kind (spec §8.9).
func updateKindOf(messageKind string) string {
	if messageKind == proto.KindRecall {
		return UpdateRecall
	}
	return UpdateMessage
}

// appendUpdates writes one update of kind to the log of every user in users (deduplicated), in
// tx, and returns where each landed. Each user takes ONE range of count pts (spec §10 F2b): a
// batch of n messages passes count = n, so pts_count = n and the returned Pts is the range END.
// serverID 0 is stored as NULL (a write with no message, like conv). No users: nothing happens.
//
// Lock order (spec §10 F2c), the same for every writer, so no two transactions wait on each other
// in a cycle:
//
//	sequencer mutex (in memory, per conversation)
//	  -> content rows (message / receipt / reaction rows, partition_epoch, event counter, ...)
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
func appendUpdates(ctx context.Context, tx pgx.Tx, kind string, conv, serverID int64, users []string, count int) (map[string]chat.UserPts, error) {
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
	rows, err := tx.Query(ctx, `
		WITH bumped AS (
		    UPDATE user_pts SET pts = pts + $2 WHERE user_id = ANY ($1) RETURNING user_id, pts
		)
		INSERT INTO user_updates (user_id, pts, pts_count, kind, conv_id, server_id)
		SELECT user_id, pts, $2, $3, $4, $5 FROM bumped
		RETURNING user_id, pts`,
		users, count, kind, conv, sid)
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

// writtenUpdates reads back the per-user pts one write left in the log, found by
// (conv_id, server_id, kind). A duplicate SEND returns them, so the retry's ACK carries the same
// pts as the first. Rows already pruned are simply missing.
func writtenUpdates(ctx context.Context, tx pgx.Tx, kind string, conv, serverID int64) (map[string]chat.UserPts, error) {
	rows, err := tx.Query(ctx,
		`SELECT user_id, pts, pts_count FROM user_updates WHERE conv_id = $1 AND server_id = $2 AND kind = $3`,
		conv, serverID, kind)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]chat.UserPts{}
	for rows.Next() {
		var u string
		var p chat.UserPts
		if err := rows.Scan(&u, &p.Pts, &p.PtsCount); err != nil {
			return nil, err
		}
		out[u] = p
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
	return appendUpdates(ctx, tx, kind, conv, at, users, 1)
}
