package postgres

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/jackc/pgx/v5"
)

// Pull implements appreaction.FrameStore: the answer of POST /reacts/pull for user (spec §3), all
// chats in ONE read-only repeatable-read transaction, so every chat is read at one point in time.
// now is the server time the caller reads first and sends back as synced_at; here it only decides
// whether a delta's `since` is older than the react log keeps (reaction.LogRetention).
//
// Per chat, in order:
//   - the caller is not an active member: {conv, FORBIDDEN};
//   - a snapshot (req.Mode): of the newest `max` messages, the ones WITH reactions, no rev filter;
//   - otherwise `msgs` (id, known rev) answers the messages whose rev is newer than the known one
//     (known 0: nothing local), and a `since` also adds the messages changed since (a react_ops row
//     newer than since) that are not in `msgs`, unfiltered. A `since` older than the retention is
//     {conv, LOG_EXPIRED} and nothing else;
//   - recalled messages and recall rows are never returned (a recall reaches the client as a message);
//   - `who` (every reaction row: user, emoji, reacted_at = message_reactions.updated_at) only on
//     messages the caller sent;
//   - `latest_on_mine`: the newest reaction by somebody else on a message the caller sent, among the chat's
//     newest SnapshotMax messages.
func (f *Frames) Pull(ctx context.Context, user string, now time.Time, req reaction.PullRequest) ([]reaction.PulledChat, error) {
	tx, err := f.p.pgx.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	out := make([]reaction.PulledChat, 0, len(req.Chats))
	for _, c := range req.Chats {
		pc, err := pullChat(ctx, tx, user, now, req.Mode == reaction.PullModeSnapshot, c)
		if err != nil {
			return nil, fmt.Errorf("pull conv %d: %w", c.Conv, err)
		}
		out = append(out, pc)
	}
	return out, tx.Commit(ctx)
}

// pullMsg is a visible message of a chat: its rev and who sent it.
type pullMsg struct {
	id, rev int64
	sender  string
}

func pullChat(ctx context.Context, tx pgx.Tx, user string, now time.Time, snapshot bool, c reaction.PullChat) (reaction.PulledChat, error) {
	var member bool
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM conv_members WHERE conv_id = $1 AND user_id = $2 AND left_at IS NULL)`,
		c.Conv, user).Scan(&member); err != nil {
		return reaction.PulledChat{}, fmt.Errorf("member: %w", err)
	}
	if !member {
		return reaction.PulledChat{Conv: c.Conv, Status: reaction.PullChatForbidden}, nil
	}

	var msgs []pullMsg
	var err error
	if snapshot {
		max := c.Max
		if max <= 0 || max > reaction.SnapshotMax {
			max = reaction.SnapshotMax
		}
		anchor := now
		if c.Anchor != nil && c.Anchor.Before(now) {
			anchor = *c.Anchor
		}
		msgs, err = snapshotMsgs(ctx, tx, c.Conv, max, c.After, anchor)
	} else {
		if c.Since != nil && c.Since.Before(now.Add(-reaction.LogRetention)) {
			return reaction.PulledChat{Conv: c.Conv, Status: reaction.PullChatLogExpired}, nil
		}
		msgs, err = changedMsgs(ctx, tx, c)
	}
	if err != nil {
		return reaction.PulledChat{}, err
	}

	out := reaction.PulledChat{Conv: c.Conv}
	if len(msgs) > 0 {
		ids := make([]int64, len(msgs))
		for i, m := range msgs {
			ids[i] = m.id
		}
		rows, err := tx.Query(ctx,
			`SELECT message_seq, user_id, react_key, count, updated_at FROM message_reactions
			  WHERE conv_id = $1 AND message_seq = ANY ($2) ORDER BY message_seq, user_id, react_key`, c.Conv, ids)
		if err != nil {
			return reaction.PulledChat{}, fmt.Errorf("reaction rows: %w", err)
		}
		byMsg := map[int64]*reaction.PulledMsg{}
		sender := map[int64]string{}
		for _, m := range msgs {
			byMsg[m.id] = &reaction.PulledMsg{Msg: m.id, Rev: m.rev, Counts: map[string]int{}, Mine: []string{}, MineCounts: map[string]int{}}
			sender[m.id] = m.sender
		}
		for rows.Next() {
			var id, n int64
			var u, key string
			var at time.Time
			if err := rows.Scan(&id, &u, &key, &n, &at); err != nil {
				rows.Close()
				return reaction.PulledChat{}, err
			}
			pm := byMsg[id]
			pm.Counts[key] += int(n)
			if u == user {
				pm.Mine = append(pm.Mine, key)
				pm.MineCounts[key] = int(n)
			}
			if sender[id] == user {
				pm.Who = append(pm.Who, reaction.WhoEntry{User: u, Emoji: key, Count: int(n), ReactedAt: at})
			}
		}
		if err := rows.Err(); err != nil {
			return reaction.PulledChat{}, err
		}
		for _, m := range msgs {
			pm := byMsg[m.id]
			slices.Sort(pm.Mine)
			out.Msgs = append(out.Msgs, *pm)
		}
	}

	// Only the chat's newest SnapshotMax messages are looked at, the snapshot's window: without it the query reads
	// every reaction ever left on my messages in the chat, so its cost would grow with the chat's history.
	var l reaction.LatestOnMine
	err = tx.QueryRow(ctx,
		`WITH newest AS (
		    SELECT server_id, sender_user FROM messages
		     WHERE conv_id = $1 AND kind = 'msg' AND recalled_at IS NULL
		     ORDER BY server_id DESC LIMIT $3)
		 SELECT r.message_seq, r.user_id, r.react_key, r.updated_at
		   FROM newest m
		   JOIN message_reactions r ON r.conv_id = $1 AND r.message_seq = m.server_id
		  WHERE m.sender_user = $2 AND r.user_id <> $2
		  ORDER BY r.updated_at DESC, r.message_seq DESC, r.user_id, r.react_key LIMIT 1`,
		c.Conv, user, reaction.SnapshotMax).Scan(&l.Msg, &l.User, &l.Emoji, &l.ReactedAt)
	switch {
	case err == nil:
		out.LatestOnMine = &l
	case err != pgx.ErrNoRows:
		return reaction.PulledChat{}, fmt.Errorf("latest on mine: %w", err)
	}
	return out, nil
}

// snapshotMsgs: of the newest max visible messages of conv, those with at least one reaction row,
// oldest first.
func snapshotMsgs(ctx context.Context, tx pgx.Tx, conv int64, max int, after int64, anchor time.Time) ([]pullMsg, error) {
	rows, err := tx.Query(ctx,
		`WITH newest AS (
		    SELECT server_id, reaction_revision, sender_user FROM messages
		     WHERE conv_id = $1 AND kind = 'msg' AND recalled_at IS NULL AND created_at <= $4
		     ORDER BY server_id DESC LIMIT $2)
		 SELECT n.server_id, n.reaction_revision, n.sender_user FROM newest n
		  WHERE n.server_id > $3 AND EXISTS (SELECT 1 FROM message_reactions r WHERE r.conv_id = $1 AND r.message_seq = n.server_id)
		  ORDER BY n.server_id`, conv, max, after, anchor)
	if err != nil {
		return nil, fmt.Errorf("snapshot: %w", err)
	}
	return scanPullMsgs(rows, nil)
}

// changedMsgs: the visible messages of c.Msgs whose rev is newer than the client's, plus, with c.Since,
// the visible messages with a react_ops row newer than since that the client did not list.
func changedMsgs(ctx context.Context, tx pgx.Tx, c reaction.PullChat) ([]pullMsg, error) {
	known := make(map[int64]int64, len(c.Msgs))
	for _, k := range c.Msgs {
		known[k.Msg] = max(known[k.Msg], k.Rev)
	}
	ids := make([]int64, 0, len(known))
	for id := range known {
		if id > c.After {
			ids = append(ids, id)
		}
	}
	if c.Since != nil {
		rows, err := tx.Query(ctx,
			`SELECT DISTINCT server_id FROM react_ops WHERE conv_id = $1 AND status = 'ok' AND rev > 0 AND created_at > $2 AND server_id > $3`,
			c.Conv, *c.Since, c.After)
		if err != nil {
			return nil, fmt.Errorf("delta: %w", err)
		}
		for rows.Next() {
			var id int64
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return nil, err
			}
			if _, listed := known[id]; !listed {
				ids = append(ids, id)
			}
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	if len(ids) == 0 {
		return nil, nil
	}
	rows, err := tx.Query(ctx,
		`SELECT server_id, reaction_revision, sender_user FROM messages
		  WHERE conv_id = $1 AND server_id = ANY ($2) AND kind = 'msg' AND recalled_at IS NULL ORDER BY server_id`, c.Conv, ids)
	if err != nil {
		return nil, fmt.Errorf("pull msgs: %w", err)
	}
	return scanPullMsgs(rows, known)
}

// scanPullMsgs reads (server_id, rev, sender) rows and closes them. With known, a message the client
// listed is kept only when its rev is newer than the known one.
func scanPullMsgs(rows pgx.Rows, known map[int64]int64) ([]pullMsg, error) {
	defer rows.Close()
	var out []pullMsg
	for rows.Next() {
		var m pullMsg
		if err := rows.Scan(&m.id, &m.rev, &m.sender); err != nil {
			return nil, err
		}
		if k, listed := known[m.id]; listed && m.rev <= k {
			continue
		}
		out = append(out, m)
	}
	return out, rows.Err()
}
