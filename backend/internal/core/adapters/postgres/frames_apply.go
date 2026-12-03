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

// msgState is what ApplyMessage holds about the locked message.
type msgState struct {
	exists, recalled bool
	rev              int64
}

// ApplyMessage is one transaction for the ops of ONE message of a REACT batch (spec §4), in this
// order:
//
//  0. Register the device (its row is react_ops' foreign key; a disabled user or revoked device is
//     refused like a non-member, nothing written).
//  1. Lock the message row FOR UPDATE. Two batches on one message are decided one after the other, so
//     two devices of one user, or two members, both count and the revision moves by one per real
//     change. Recall takes the same lock (lockRecallable), so a tap can't land on a message being
//     recalled.
//  2. Read what Decide needs once: membership, the members' reaction rows of the message, the
//     published react ids. The in-memory copy follows the ops' own writes.
//  3. Per item, in order: look up its react_ops row (a seen id replays its answer), Decide
//     (domain/reaction), and for an applied op write message_reactions (the actor's absolute count,
//     or no rows for a clear) and a react_ops row (applied: rev and count; rejected: code, no rev).
//     A replay writes nothing, an id_reused is not stored, a clear with nothing to remove
//     writes only its react_ops row (so a resend replays) and does not move the rev.
//  4. The message's reaction_revision, once.
//
// Nothing is written to user_updates or the outbox: reactions are off the pts log (v10). The caller
// signals the other devices after COMMIT; a device that misses it learns from its next pull.
func (f *Frames) ApplyMessage(ctx context.Context, a reaction.Actor, conv, serverID int64, items []reaction.Item) (reaction.MsgOutcome, error) {
	var out reaction.MsgOutcome
	tx, err := f.p.pgx.Begin(ctx)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(ctx)

	switch err := register(ctx, tx, a.User, a.Device, conv); {
	case errors.Is(err, chat.ErrUserDisabled), errors.Is(err, chat.ErrDeviceRevoked):
		o := reaction.MsgOutcome{}
		for _, it := range items {
			o.Rejected = append(o.Rejected, reaction.Rejected{ClientReactID: it.ClientReactID, Code: reaction.CodeForbidden})
		}
		return o, nil
	case err != nil:
		return out, err
	}

	msgs, err := lockMessages(ctx, tx, conv, []int64{serverID})
	if err != nil {
		return out, err
	}
	m := msgs[serverID]
	var member bool
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM conv_members WHERE conv_id = $1 AND user_id = $2 AND left_at IS NULL)`,
		conv, a.User).Scan(&member); err != nil {
		return out, fmt.Errorf("member: %w", err)
	}
	sets, err := reactionSets(ctx, tx, conv, []int64{serverID})
	if err != nil {
		return out, err
	}
	set := sets[serverID]
	keys := map[string]bool{}
	for _, it := range items {
		if it.ReactKey != "" {
			keys[it.ReactKey] = true
		}
	}
	ids, err := publishedReactIDs(ctx, tx, keys)
	if err != nil {
		return out, err
	}

	rev := int64(0)
	if m != nil {
		rev = m.rev
	}
	touched := false
	for _, it := range items {
		st := reaction.ItemState{Conv: conv, Member: member, Revision: rev}
		if m != nil {
			st.Exists, st.Recalled = m.exists, m.recalled
		}
		if st.Prior, err = seenReact(ctx, tx, a, it); err != nil {
			return out, err
		}
		_, st.KnownReact = ids[it.ReactKey]
		for _, r := range set {
			if r.User == a.User {
				st.HasReacts = true
				if r.ReactKey == it.ReactKey {
					st.Count, st.HasReactKey = r.Count, true
				}
			}
		}
		d := reaction.Decide(st, it)
		if d.Status == reaction.StatusRejected {
			out.Rejected = append(out.Rejected, reaction.Rejected{ClientReactID: it.ClientReactID, Code: d.Code})
		}
		switch {
		case d.Replay, d.Code == reaction.CodeIDReused:
			// A repeated answer is already a row; a reused id belongs to the first op.
		case d.Status == reaction.StatusOK && !d.Write:
			// A clear with nothing to remove: OK at the same rev, no reaction row, no signal. The op is
			// recorded all the same, so a lost-ACK resend replays and cannot clear what another device
			// of the actor added in between.
			if err := recordOp(ctx, tx, a, conv, it, d); err != nil {
				return out, err
			}
		case d.Write:
			if set, err = writeTap(ctx, tx, a, conv, it, d, ids[it.ReactKey], set); err != nil {
				return out, err
			}
			rev, touched = d.Rev, true
			out.Changed = true
			if it.Op == reaction.OpAdd {
				out.Effect = it.Effect
			}
			if err := recordOp(ctx, tx, a, conv, it, d); err != nil {
				return out, err
			}
		default:
			if err := recordOp(ctx, tx, a, conv, it, d); err != nil {
				return out, err
			}
		}
	}
	if touched {
		if _, err := tx.Exec(ctx, `UPDATE messages SET reaction_revision = $3 WHERE conv_id = $1 AND server_id = $2`,
			conv, serverID, rev); err != nil {
			return out, fmt.Errorf("react revision: %w", err)
		}
	}
	if member && m != nil && m.exists && !m.recalled {
		st := stateOf(serverID, rev, set, a.User)
		out.State = &st
	}
	if f.beforeCommit != nil {
		if err := f.beforeCommit(ctx, tx); err != nil {
			return reaction.MsgOutcome{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return reaction.MsgOutcome{}, err
	}
	return out, nil
}

// stateOf folds a message's reaction rows into its wire state: the total count per emoji over every
// member, the emojis user has on it, sorted, and user's own taps per emoji. All are non-nil.
func stateOf(serverID, rev int64, set []chat.Reaction, user string) reaction.MsgState {
	st := reaction.MsgState{Msg: serverID, Rev: rev, Counts: map[string]int{}, Mine: []string{}, MineCounts: map[string]int{}}
	for _, r := range set {
		st.Counts[r.ReactKey] += int(r.Count)
		if r.User == user {
			st.Mine = append(st.Mine, r.ReactKey)
			st.MineCounts[r.ReactKey] = int(r.Count)
		}
	}
	slices.Sort(st.Mine)
	return st
}

// MsgStates implements appreaction.FrameStore: the state (rev, counts, mine) of conv's messages ids
// for user. A message user cannot see is left out: user is not an active member, the message does
// not exist, or it is a recall row or recalled.
func (f *Frames) MsgStates(ctx context.Context, user string, conv int64, ids []int64) ([]reaction.MsgState, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	var member bool
	if err := f.p.pgx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM conv_members WHERE conv_id = $1 AND user_id = $2 AND left_at IS NULL)`,
		conv, user).Scan(&member); err != nil {
		return nil, fmt.Errorf("member: %w", err)
	}
	if !member {
		return nil, nil
	}
	rows, err := f.p.pgx.Query(ctx,
		`SELECT server_id, reaction_revision FROM messages
		  WHERE conv_id = $1 AND server_id = ANY ($2) AND kind = 'msg' AND recalled_at IS NULL ORDER BY server_id`, conv, ids)
	if err != nil {
		return nil, fmt.Errorf("msg states: %w", err)
	}
	revs := map[int64]int64{}
	var visible []int64
	for rows.Next() {
		var sid, rev int64
		if err := rows.Scan(&sid, &rev); err != nil {
			rows.Close()
			return nil, err
		}
		revs[sid] = rev
		visible = append(visible, sid)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	sets, err := reactionSets(ctx, f.p.pgx, conv, visible)
	if err != nil {
		return nil, err
	}
	out := make([]reaction.MsgState, 0, len(visible))
	for _, sid := range visible {
		out = append(out, stateOf(sid, revs[sid], sets[sid], user))
	}
	return out, nil
}

// Priors implements appreaction.FrameStore: the react_ops rows of the actor's ids, in one query.
func (f *Frames) Priors(ctx context.Context, a reaction.Actor, ids []string) (map[string]reaction.Prior, error) {
	out := map[string]reaction.Prior{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := f.p.pgx.Query(ctx,
		`SELECT client_react_id, conv_id, server_id, COALESCE(react_key, ''), op, status, COALESCE(code, ''), COALESCE(rev, 0), COALESCE(count, 0)
		   FROM react_ops WHERE user_id = $1 AND device_id = $2 AND client_react_id = ANY ($3)`,
		a.User, a.Device, ids)
	if err != nil {
		return nil, fmt.Errorf("react priors: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var p reaction.Prior
		var id, op, status string
		if err := rows.Scan(&id, &p.Conv, &p.Item.ServerID, &p.Item.ReactKey, &op, &status, &p.Code, &p.Rev, &p.Count); err != nil {
			return nil, err
		}
		p.Item.ClientReactID, p.Status = id, reaction.Status(status)
		p.Item.Op = opOf(op)
		out[id] = p
	}
	return out, rows.Err()
}

// opOf maps react_ops.op to the domain's op.
func opOf(op string) reaction.OpKind {
	if op == "clear" {
		return reaction.OpClear
	}
	return reaction.OpAdd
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

// reactionSets reads every member's reaction rows of the messages, sorted by (user, react).
func reactionSets(ctx context.Context, tx querier, conv int64, sids []int64) (map[int64][]chat.Reaction, error) {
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
	p.Item.Op = opOf(op)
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
// it, an empty clear OK at rev 0, a rejected one with its code and no rev. react_key is NULL for a clear of everything. The
// effect is not stored (it only rides on the REACT_SIGNAL).
func recordOp(ctx context.Context, tx pgx.Tx, a reaction.Actor, conv int64, it reaction.Item, d reaction.Decision) error {
	var key, code, rev, count any
	if it.ReactKey != "" {
		key = it.ReactKey
	}
	if d.Status == reaction.StatusOK {
		rev, count = d.Rev, d.Count
		if !d.Write {
			rev = int64(0) // an empty clear has no revision of its own (migration 003): a replay answers the current state
		}
	} else {
		code = d.Code
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO react_ops (user_id, device_id, client_react_id, conv_id, server_id, rev, react_key, op, status, code, count)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
		a.User, a.Device, it.ClientReactID, conv, it.ServerID, rev, key, it.Op.String(), string(d.Status), code, count); err != nil {
		return fmt.Errorf("react op: %w", err)
	}
	return nil
}
