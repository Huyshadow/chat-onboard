package postgres

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/jackc/pgx/v5"
)

// msgState is what ApplyBatch holds about one locked message.
type msgState struct {
	exists, recalled bool
	rev              int64
	touched          bool
}

// ApplyBatch is one transaction for a whole REACT batch (spec §6.5, §10 F2c), in this order:
//
//  0. Register the device (its row is react_ops' foreign key; a disabled user or revoked device is
//     refused like a non-member, nothing written).
//  1. Lock the batch's message rows FOR UPDATE, sorted by server_id. Two batches on one message are
//     decided one after the other, so two members tapping at once both count and the revision
//     moves by one each. Recall takes the same lock (lockRecallable), so a tap can't land on a
//     message being recalled.
//  2. Read what Decide needs once for the batch: membership, the members' reaction rows of those
//     messages, the published react ids. The in-memory copy follows the batch's own writes.
//  3. Per item, in order: look up its react_ops row (a seen id replays its answer), Decide
//     (domain/reaction), and for an applied tap write message_reactions (the actor's absolute count,
//     or no rows for a clear), a react_ops row (applied: rev and count; rejected: code, no rev) and
//     the outbox row (conv, server_id, react, rev). A replay writes nothing; id_reused is not stored.
//  4. The messages' reaction_revision, then the conversations row FOR SHARE and the active members,
//     then LAST, one `react` update per applied item per member (pts_count 1, the item's rev):
//     user_pts rows are locked sorted, just before COMMIT (lock order F2c).
//
// The ACK follows COMMIT, and fan-out starts after it (the application's ReactScheduler); the
// outbox rows are what deliver the updates if that fast path never runs.
func (f *Frames) ApplyBatch(ctx context.Context, a reaction.Actor, conv int64, items []reaction.Item) ([]reaction.ItemResult, error) {
	res := make([]reaction.ItemResult, len(items))
	for i, it := range items {
		res[i] = reaction.ItemResult{ClientReactID: it.ClientReactID, Item: it}
	}
	tx, err := f.p.pgx.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	switch err := register(ctx, tx, a.User, a.Device, conv); {
	case errors.Is(err, chat.ErrUserDisabled), errors.Is(err, chat.ErrDeviceRevoked):
		for i := range res {
			res[i].Status, res[i].Code = reaction.StatusRejected, reaction.CodeForbidden
		}
		return res, nil
	case err != nil:
		return nil, err
	}

	var sids []int64
	keys := map[string]bool{}
	for _, it := range items {
		if !slices.Contains(sids, it.ServerID) {
			sids = append(sids, it.ServerID)
		}
		if it.ReactKey != "" {
			keys[it.ReactKey] = true
		}
	}
	slices.Sort(sids)
	msgs, err := lockMessages(ctx, tx, conv, sids)
	if err != nil {
		return nil, err
	}
	var member bool
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM conv_members WHERE conv_id = $1 AND user_id = $2 AND left_at IS NULL)`,
		conv, a.User).Scan(&member); err != nil {
		return nil, fmt.Errorf("member: %w", err)
	}
	sets, err := reactionSets(ctx, tx, conv, sids)
	if err != nil {
		return nil, err
	}
	ids, err := publishedReactIDs(ctx, tx, keys)
	if err != nil {
		return nil, err
	}

	var applied []int // indexes of the items written now, in order
	for i, it := range items {
		m := msgs[it.ServerID]
		st := reaction.ItemState{Conv: conv, Member: member}
		if m != nil {
			st.Exists, st.Recalled, st.Revision = m.exists, m.recalled, m.rev
		}
		if st.Prior, err = seenReact(ctx, tx, a, it); err != nil {
			return nil, err
		}
		_, st.KnownReact = ids[it.ReactKey]
		for _, r := range sets[it.ServerID] {
			if r.User == a.User {
				st.HasReacts = true
				if r.ReactKey == it.ReactKey {
					st.Count, st.HasReactKey = r.Count, true
				}
			}
		}
		d := reaction.Decide(st, it)
		res[i].Status, res[i].Code, res[i].Rev, res[i].Count, res[i].Replay = d.Status, d.Code, d.Rev, d.Count, d.Replay
		switch {
		case d.Replay && d.Status == reaction.StatusOK:
			// The ACK of the first answer was lost: give back its ORIGINAL pts.
			if res[i].Pts, err = writtenUpdates(ctx, tx, UpdateReact, conv, it.ServerID, d.Rev); err != nil {
				return nil, err
			}
		case d.Replay, d.Code == reaction.CodeIDReused:
			// A repeated rejection is already a row; a reused id belongs to the first tap.
		case d.Status == reaction.StatusOK && !d.Write:
			// A clear with nothing to remove: OK at the same rev, no row, no update. It is
			// reported like a replay (nothing to push).
			res[i].Replay = true
		case d.Write:
			if sets[it.ServerID], err = writeTap(ctx, tx, a, conv, it, d, ids[it.ReactKey], sets[it.ServerID]); err != nil {
				return nil, err
			}
			m.rev, m.touched = d.Rev, true
			res[i].Set = slices.Clone(sets[it.ServerID])
			applied = append(applied, i)
			if err := recordOp(ctx, tx, a, conv, it, d); err != nil {
				return nil, err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO outbox (conv_id, server_id, kind, rev) VALUES ($1, $2, 'react', $3)`,
				conv, it.ServerID, d.Rev); err != nil {
				return nil, fmt.Errorf("react outbox: %w", err)
			}
		default:
			if err := recordOp(ctx, tx, a, conv, it, d); err != nil {
				return nil, err
			}
		}
	}

	for _, sid := range sids {
		if m := msgs[sid]; m != nil && m.touched {
			if _, err := tx.Exec(ctx, `UPDATE messages SET reaction_revision = $3 WHERE conv_id = $1 AND server_id = $2`,
				conv, sid, m.rev); err != nil {
				return nil, fmt.Errorf("react revision: %w", err)
			}
		}
	}
	if len(applied) > 0 {
		// Hold the conversation row (FOR SHARE) from the member read to COMMIT, like a send.
		if _, err := tx.Exec(ctx, `SELECT 1 FROM conversations WHERE conv_id = $1 FOR SHARE`, conv); err != nil {
			return nil, err
		}
		members, err := activeMembers(ctx, tx, conv)
		if err != nil {
			return nil, err
		}
		for _, i := range applied {
			if res[i].Pts, err = appendUpdates(ctx, tx, UpdateReact, conv, items[i].ServerID, members, 1, res[i].Rev); err != nil {
				return nil, err
			}
		}
	}
	if f.beforeCommit != nil {
		if err := f.beforeCommit(ctx, tx); err != nil {
			return nil, err
		}
	}
	return res, tx.Commit(ctx)
}

// lockMessages locks conv's messages sids (sorted) FOR UPDATE and reads their state. A missing
// server_id is simply absent from the map.
func lockMessages(ctx context.Context, tx pgx.Tx, conv int64, sids []int64) (map[int64]*msgState, error) {
	rows, err := tx.Query(ctx,
		`SELECT server_id, kind, recalled_at IS NOT NULL, reaction_revision FROM messages
		  WHERE conv_id = $1 AND server_id = ANY ($2) ORDER BY server_id FOR UPDATE`, conv, sids)
	if err != nil {
		return nil, fmt.Errorf("lock messages: %w", err)
	}
	defer rows.Close()
	out := map[int64]*msgState{}
	for rows.Next() {
		var sid int64
		var kind string
		m := &msgState{}
		if err := rows.Scan(&sid, &kind, &m.recalled, &m.rev); err != nil {
			return nil, err
		}
		// A recall row is a message of its own but not one anybody can react to.
		m.exists = kind == "msg"
		out[sid] = m
	}
	return out, rows.Err()
}

// reactionSets reads every member's reaction rows of the messages, sorted by (user, react), the
// order a push carries them in.
func reactionSets(ctx context.Context, tx pgx.Tx, conv int64, sids []int64) (map[int64][]chat.Reaction, error) {
	rows, err := tx.Query(ctx,
		`SELECT message_seq, user_id, react_key, count FROM message_reactions
		  WHERE conv_id = $1 AND message_seq = ANY ($2) ORDER BY message_seq, user_id, react_key`, conv, sids)
	if err != nil {
		return nil, fmt.Errorf("reaction sets: %w", err)
	}
	defer rows.Close()
	out := map[int64][]chat.Reaction{}
	for rows.Next() {
		var sid int64
		var r chat.Reaction
		if err := rows.Scan(&sid, &r.User, &r.ReactKey, &r.Count); err != nil {
			return nil, err
		}
		out[sid] = append(out[sid], r)
	}
	return out, rows.Err()
}

// publishedReactIDs maps each of keys that is in the published catalogue to its react_id.
func publishedReactIDs(ctx context.Context, tx pgx.Tx, keys map[string]bool) (map[string]string, error) {
	out := map[string]string{}
	if len(keys) == 0 {
		return out, nil
	}
	var ks []string
	for k := range keys {
		ks = append(ks, k)
	}
	rows, err := tx.Query(ctx, `SELECT react_key, react_id::text FROM reacts WHERE status = 'published' AND react_key = ANY ($1)`, ks)
	if err != nil {
		return nil, fmt.Errorf("published reacts: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var k, id string
		if err := rows.Scan(&k, &id); err != nil {
			return nil, err
		}
		out[k] = id
	}
	return out, rows.Err()
}

// seenReact reads the react_ops row of (actor, client_react_id) in tx: what Decide replays.
func seenReact(ctx context.Context, tx pgx.Tx, a reaction.Actor, it reaction.Item) (*reaction.Prior, error) {
	var p reaction.Prior
	var op, status string
	err := tx.QueryRow(ctx,
		`SELECT conv_id, server_id, COALESCE(react_key, ''), op, status, COALESCE(code, ''), COALESCE(rev, 0), COALESCE(count, 0)
		   FROM react_ops WHERE user_id = $1 AND device_id = $2 AND client_react_id = $3`,
		a.User, a.Device, it.ClientReactID).Scan(&p.Conv, &p.Item.ServerID, &p.Item.ReactKey, &op, &status, &p.Code, &p.Rev, &p.Count)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("seen react id: %w", err)
	}
	p.Item.ClientReactID, p.Status = it.ClientReactID, reaction.Status(status)
	p.Item.Op = reaction.OpAdd
	if op == "clear" {
		p.Item.Op = reaction.OpClear
	}
	return &p, nil
}

// writeTap stores an APPLIED tap: the actor's absolute count of the react (an add) or none of
// their rows (a clear), and returns the message's new full set.
func writeTap(ctx context.Context, tx pgx.Tx, a reaction.Actor, conv int64, it reaction.Item, d reaction.Decision,
	reactID string, set []chat.Reaction) ([]chat.Reaction, error) {
	if it.Op == reaction.OpClear {
		// ReactKey set: that emoji only; empty: everything of mine on the message.
		if _, err := tx.Exec(ctx,
			`DELETE FROM message_reactions WHERE conv_id = $1 AND message_seq = $2 AND user_id = $3
			    AND ($4 = '' OR react_key = $4)`,
			conv, it.ServerID, a.User, it.ReactKey); err != nil {
			return nil, fmt.Errorf("react row: %w", err)
		}
		return slices.DeleteFunc(set, func(r chat.Reaction) bool {
			return r.User == a.User && (it.ReactKey == "" || r.ReactKey == it.ReactKey)
		}), nil
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count)
		 VALUES ($1, $2, $3, $4, $5, $6)
		 ON CONFLICT (conv_id, message_seq, user_id, react_key) DO UPDATE
		    SET react_id = EXCLUDED.react_id, count = EXCLUDED.count, updated_at = now()`,
		conv, it.ServerID, a.User, it.ReactKey, reactID, d.Count); err != nil {
		return nil, fmt.Errorf("react row: %w", err)
	}
	row := chat.Reaction{User: a.User, ReactKey: it.ReactKey, Count: d.Count}
	i, found := slices.BinarySearchFunc(set, row, func(x, y chat.Reaction) int {
		if c := cmpString(x.User, y.User); c != 0 {
			return c
		}
		return cmpString(x.ReactKey, y.ReactKey)
	})
	if found {
		set[i] = row
	} else {
		set = slices.Insert(set, i, row)
	}
	return set, nil
}

func cmpString(a, b string) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	}
	return 0
}

// recordOp writes the item's react_ops row: an applied tap with its rev and the actor's count after
// it, a rejected one with its code and no rev. react_key is NULL for a clear and effect for a click.
func recordOp(ctx context.Context, tx pgx.Tx, a reaction.Actor, conv int64, it reaction.Item, d reaction.Decision) error {
	var key, effect, code, rev, count any
	if it.ReactKey != "" {
		key = it.ReactKey
	}
	if it.Effect == reaction.EffectBig {
		effect = it.Effect
	}
	if d.Status == reaction.StatusOK {
		rev, count = d.Rev, d.Count
	} else {
		code = d.Code
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO react_ops (user_id, device_id, client_react_id, conv_id, server_id, rev, react_key, op, effect, status, code, count)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
		a.User, a.Device, it.ClientReactID, conv, it.ServerID, rev, key, it.Op.String(), effect, string(d.Status), code, count); err != nil {
		return fmt.Errorf("react op: %w", err)
	}
	return nil
}
