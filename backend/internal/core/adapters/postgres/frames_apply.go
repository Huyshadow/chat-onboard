package postgres

import (
	"context"
	"errors"
	"fmt"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"log/slog"
	"slices"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/platform/observability"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/jackc/pgx/v5"
)

// ApplyMessage is one transaction for the ops of ONE message of a REACT batch (spec: the react log), in
// this order:
//
//  0. Register the device (its row is react_ops' foreign key; a disabled user or revoked device is
//     refused like a non-member, nothing written).
//  1. Take pg_advisory_xact_lock on (user, conv, message), BEFORE anything else, so before the
//     transaction has an xid. It is held until COMMIT and serialises only the SAME user on the SAME
//     message, which is the one place order matters: a clear's amount is "my adds since my last clear",
//     so my laptop's add and my phone's clear must run one after the other or the clear would miss the
//     add and that +1 would stick forever. Other members hash to other keys and run in parallel. It goes
//     first because a row's id is built from the xid (see opWriter) and "my adds since my last clear" is
//     read in id order: if anything wrote before the lock, a transaction could get the lower xid but the
//     later turn, and its rows would sort before the rows it was decided after. Taking the lock first
//     makes xid order equal lock order for one user's ops on one message.
//  2. Read, without locking, whether the actor is an active member and whether the message exists and
//     is not recalled, and the transaction's xid (every row's id is built from it, step 4). No FOR UPDATE
//     or FOR SHARE on the message row: a tap does not touch it, so twenty members tapping one message
//     never wait for each other. (A recall that lands between this read and the COMMIT leaves a row on a
//     recalled message; the rows of a recalled message stop mattering and the client hides them.)
//  3. Read what Decide needs once: the published react ids, the actor's own held counts per emoji
//     (adds since the last clear of it, from react_ops itself; how many add rows that read is a metric,
//     react_held_rows, because it grows with the actor's taps on the message) and the react_ops rows of
//     every op's id (what a seen id replays). The in-memory copies follow the ops' own writes.
//  4. Per item, in order: Decide (domain/reaction), then queue ONE row for react_ops: an add (amount 1),
//     a clear (the amount the server counted; a clear of everything is one row per emoji I hold, or one
//     row of amount 0 when I hold none), or a rejection (a code, no seq worth returning). A row is never
//     updated; its id, its seq in the chat's log, is txid * 4096 + its ordinal in this transaction (0, 1,
//     2, ... one per row written, at most reaction.MaxRowsPerTx: past that the batch is a bad request).
//     A replay writes nothing, an id_reused is not stored.
//  5. Send the queued rows in ONE round trip (a pgx batch). The ids are known before the INSERT, so
//     nothing has to come back. With steps 2-3 that makes a message's transaction about nine round trips
//     whatever the number of ops; before, every op cost two (its id lookup and its INSERT), and the
//     actor's advisory lock is held for all of them.
//
// There is no message_reactions write and no messages.reaction_revision update: the server keeps no
// totals, a client sums the rows it pulls. Nothing goes to user_updates or the outbox either
// (reactions are off the pts log). After COMMIT the lines react.logged (one per row written) and
// react.clear_mismatch (the client's amount hint was wrong) are logged and the caller signals the
// other devices; a device that misses the signal learns from its next pull.
func (f *Frames) ApplyMessage(ctx context.Context, a reaction.Actor, conv, serverID int64, items []reaction.Item) (reaction.MsgOutcome, error) {
	var out reaction.MsgOutcome
	tx, err := f.p.pgx.Begin(ctx)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(ctx)

	// First thing, before register (which writes and so takes the xid): see step 1 above.
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
		fmt.Sprintf("%s:%d:%d", a.User, conv, serverID)); err != nil {
		return out, fmt.Errorf("react lock: %w", err)
	}

	switch err := register(ctx, tx, a.User, a.Device, conv); {
	case errors.Is(err, chat.ErrUserDisabled), errors.Is(err, chat.ErrDeviceRevoked):
		o := reaction.MsgOutcome{}
		for _, it := range items {
			o.Ops = append(o.Ops, reaction.OpResult{ClientReactID: it.ClientReactID, Status: reaction.StatusRejected, Code: reaction.CodeForbidden, Outcome: reaction.OutcomeRejected})
		}
		return o, nil
	case err != nil:
		return out, err
	}

	var member bool
	var kind *string
	var recalled *bool
	w := opWriter{a: a, conv: conv, sid: serverID}
	// pg_current_xact_id() comes after the lock (step 1): it assigns the xid if register wrote nothing.
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM conv_members WHERE conv_id = $1 AND user_id = $2 AND left_at IS NULL),
		        m.kind, m.recalled_at IS NOT NULL, `+opIDExpr+`
		   FROM (SELECT 1) one LEFT JOIN messages m ON m.conv_id = $1 AND m.server_id = $3`,
		conv, a.User, serverID).Scan(&member, &kind, &recalled, &w.base); err != nil {
		return out, fmt.Errorf("member and message: %w", err)
	}
	// A recall row is a message of its own but not one anybody can react to.
	exists := kind != nil && *kind == "msg"
	isRecalled := recalled != nil && *recalled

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
	heldStart := time.Now()
	held, scanned, err := heldCounts(ctx, tx, conv, serverID, a.User)
	if err != nil {
		return out, err
	}
	observeHeld(ctx, conv, serverID, a.User, scanned, time.Since(heldStart))
	opIDs := make([]string, len(items))
	for i, it := range items {
		opIDs[i] = it.ClientReactID
	}
	// seen is every op's earlier row; w adds the rows this transaction writes, so an id that comes twice
	// in the ops is decided against its first row like a resend.
	seen, err := priorsOf(ctx, tx, a, opIDs)
	if err != nil {
		return out, err
	}
	w.seen = seen

	var logged []loggedRow
	var mismatches []clearMismatch
	var maxSeq int64
	effect := ""
	for _, it := range items {
		st := reaction.ItemState{Conv: conv, Member: member, Exists: exists, Recalled: isRecalled, ClearAmounts: held}
		if p, ok := seen[it.ClientReactID]; ok {
			st.Prior = &p
		}
		_, st.KnownReact = ids[it.ReactKey]
		st.Count = held[it.ReactKey] + f.tapsBefore
		d := reaction.Decide(st, it)
		res := reaction.OpResult{ClientReactID: it.ClientReactID, Status: d.Status, Code: d.Code, Seq: d.Seq, Outcome: reaction.OutcomeOf(d)}
		switch {
		case d.Replay, d.Code == reaction.CodeIDReused:
			// A repeated answer is already a row (its seq is Decide's); a reused id belongs to the first op.
		case d.Status == reaction.StatusRejected:
			if _, err := w.add(it, it.ClientReactID, it.ReactKey, d, 0); err != nil {
				return out, err
			}
		case it.Op == reaction.OpAdd:
			if res.Seq, err = w.add(it, it.ClientReactID, it.ReactKey, d, 1); err != nil {
				return out, err
			}
			held[it.ReactKey]++
			effect = it.Effect
			maxSeq = max(maxSeq, res.Seq)
			logged = append(logged, loggedRow{res.Seq, "add", it.ReactKey, 1})
		default:
			// A clear. The amount is the server's count, whatever the client hinted.
			if it.Amount != 0 && it.Amount != d.Amount {
				mismatches = append(mismatches, clearMismatch{it.ClientReactID, it.Amount, d.Amount})
			}
			cleared := []string{it.ReactKey} // one emoji, or:
			if it.ReactKey == "" {
				cleared = cleared[:0]
				for k := range held {
					if held[k] > 0 {
						cleared = append(cleared, k)
					}
				}
				slices.Sort(cleared)
			}
			if len(cleared) == 0 {
				cleared = []string{it.ReactKey} // nothing held: one row of amount 0 keeps the op's id
			}
			// One row per emoji. client_react_id is the op's primary key, so the rows before the last take
			// a derived id and the LAST one keeps the op's own id: it is inserted last, its seq is the op's
			// highest, and a replay of the op finds it.
			for i, k := range cleared {
				amt := held[k]
				if it.ReactKey != "" {
					amt = d.Amount
				}
				id := it.ClientReactID
				if i < len(cleared)-1 {
					id += "#" + k
				}
				seq, err := w.add(it, id, k, d, amt)
				if err != nil {
					return out, err
				}
				res.Seq = seq
				if amt > 0 {
					maxSeq = max(maxSeq, seq)
				}
				logged = append(logged, loggedRow{seq, "clear", k, amt})
				delete(held, k)
			}
		}
		out.Ops = append(out.Ops, res)
	}
	if maxSeq > 0 {
		out.Signal = &chat.ReactSignalItem{Msg: serverID, Seq: maxSeq, By: a.User, Effect: effect}
	}
	if err := w.flush(ctx, tx); err != nil {
		return reaction.MsgOutcome{}, err
	}
	if f.beforeCommit != nil {
		if err := f.beforeCommit(ctx, tx); err != nil {
			return reaction.MsgOutcome{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return reaction.MsgOutcome{}, err
	}
	// Logged after the commit, so a rolled back message leaves no line. Keys fixed: Loki queries parse them.
	// Debug, not info: it is one line per tap, and a hot message would make the log the cost. The user is
	// user_hash (observability.UserHash), never the id: the same value the client observer logs, so lines still join.
	uh := observability.UserHash(a.User)
	for _, r := range logged {
		slog.DebugContext(ctx, "react.logged", "conv", conv, "msg", serverID, "seq", r.seq, "op", r.op, "amount", r.amount, "user_hash", uh)
	}
	for _, m := range mismatches {
		slog.WarnContext(ctx, "react.clear_mismatch", "conv", conv, "msg", serverID, "id", m.id, "hint", m.hint, "computed", m.computed, "user_hash", uh)
	}
	return out, nil
}

// loggedRow is a row ApplyMessage appended, for the react.logged line after COMMIT.
type loggedRow struct {
	seq    int64
	op     string
	key    string
	amount int64
}

// clearMismatch is a clear whose client hint differs from the amount the server counted.
type clearMismatch struct {
	id             string
	hint, computed int64
}

// heldCounts is, per react key, how many taps of it user holds on the message: their ok adds since their
// last ok clear of that key (a clear row with no key, written by an older server for "everything", counts
// as a clear of every key). It reads react_ops through react_ops_user_msg (conv, message, user, id) and
// is only correct under the user's advisory lock on the message.
//
// scanned is how many add rows it read: ALL the user's adds on the message, also those before a clear,
// because "since the last clear" is decided per row. That is the read that grows with taps (the
// benchmark BenchmarkHeldCounts: one tap goes from about 3 ms at 100 rows to about 24 ms at 10,000), so
// ApplyMessage reports it (observeHeld) instead of the store keeping totals, which would undo the log.
func heldCounts(ctx context.Context, tx pgx.Tx, conv, sid int64, user string) (map[string]int64, int64, error) {
	// Each emoji's last clear is read once (c), not once per add row: a subquery per row costs seconds at
	// 10,000 rows. The clear with no key (older servers' "everything") is the scalar subquery, also read once.
	rows, err := tx.Query(ctx,
		`WITH c AS (SELECT react_key, max(id) AS last FROM react_ops
		             WHERE conv_id = $1 AND server_id = $2 AND user_id = $3 AND op = 'clear' AND status = 'ok'
		             GROUP BY react_key)
		 SELECT a.react_key,
		        count(*) FILTER (WHERE a.id > GREATEST(COALESCE(k.last, 0),
		                                               COALESCE((SELECT last FROM c WHERE react_key IS NULL), 0))),
		        count(*)
		   FROM react_ops a LEFT JOIN c k ON k.react_key = a.react_key
		  WHERE a.conv_id = $1 AND a.server_id = $2 AND a.user_id = $3
		    AND a.op = 'add' AND a.status = 'ok' AND a.react_key IS NOT NULL
		  GROUP BY a.react_key`, conv, sid, user)
	if err != nil {
		return nil, 0, fmt.Errorf("held counts: %w", err)
	}
	defer rows.Close()
	out := map[string]int64{}
	var scanned int64
	for rows.Next() {
		var k string
		var n, all int64
		if err := rows.Scan(&k, &n, &all); err != nil {
			return nil, 0, err
		}
		if n > 0 { // a key cleared since its last add is not held: absent, as before
			out[k] = n
		}
		scanned += all
	}
	return out, scanned, rows.Err()
}

// heldScanLogRows is the scanned count from which one apply logs react.held_scan (info): few messages
// get there, and those are the ones to look at. A var so a test can lower it.
var heldScanLogRows int64 = 1000

// observeHeld records one heldCounts read: react_held_reads +1, react_held_rows +scanned, react_held_ms,
// and a react.held_scan line when the read was large.
func observeHeld(ctx context.Context, conv, sid int64, user string, scanned int64, d time.Duration) {
	metrics.ReactHeldReads.Add(1)
	metrics.ReactHeldRows.Add(scanned)
	metrics.ReactHeldLatency.Observe(d)
	if scanned >= heldScanLogRows {
		slog.InfoContext(ctx, "react.held_scan", "conv", conv, "msg", sid, "user_hash", observability.UserHash(user), "rows", scanned, "ms", d.Milliseconds())
	}
}

// Priors implements appreaction.FrameStore: the react_ops rows of the actor's ids, in one query.
func (f *Frames) Priors(ctx context.Context, a reaction.Actor, ids []string) (map[string]reaction.Prior, error) {
	return priorsOf(ctx, f.p.pgx, a, ids)
}

// priorsOf reads the react_ops rows of (actor, ids): what Decide replays, keyed by client_react_id. q is
// the pool (Priors, before any transaction) or ApplyMessage's transaction.
func priorsOf(ctx context.Context, q querier, a reaction.Actor, ids []string) (map[string]reaction.Prior, error) {
	out := map[string]reaction.Prior{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := q.Query(ctx,
		`SELECT client_react_id, conv_id, server_id, COALESCE(react_key, ''), op, status, COALESCE(code, ''), COALESCE(id, 0), COALESCE(count, 0)
		   FROM react_ops WHERE user_id = $1 AND device_id = $2 AND client_react_id = ANY ($3)`,
		a.User, a.Device, ids)
	if err != nil {
		return nil, fmt.Errorf("react priors: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var p reaction.Prior
		var id, op, status string
		if err := rows.Scan(&id, &p.Conv, &p.Item.ServerID, &p.Item.ReactKey, &op, &status, &p.Code, &p.Seq, &p.Count); err != nil {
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

// opIDExpr is the SQL of a new react_ops row's id before its ordinal is added: the writing transaction's
// xid times 4096. xid8 is 64 bits (epoch << 32 | xid); the text round trip is how Postgres converts it to
// bigint. The product stays below 2^53 (so a JavaScript client can hold a seq exactly) while the xid is below
// 2^41, about 2.2 trillion transactions.
const opIDExpr = `pg_current_xact_id()::text::bigint * 4096`

// opWriter queues the react_ops rows of one message's transaction and sends them in one round trip
// (flush). base is opIDExpr read in that transaction; a row's id is base + its ordinal (0, 1, 2, ...), the
// number the INSERT used to compute itself, so it is known before the row is sent. Why the id is not the
// sequence's: a reader of the log moves a cursor past what it has read and relies on "a row that shows up
// later has a higher seq than everything already returned". With a sequence a transaction can take ids
// 51..62 while another with a HIGHER xid takes 55; the first commits, the reader returns 51..62, and 55 is
// passed for good. With the xid in the id, seq order is xid order, and the reader's txid horizon (Log) is
// then exact. 4096 ordinals per transaction is the cap (reaction.MaxRowsPerTx); the column's sequence
// default stays only for rows written before this.
type opWriter struct {
	a         reaction.Actor
	conv, sid int64
	base      int64 // opIDExpr: xid * 4096
	ord       int   // the next row's ordinal
	batch     pgx.Batch
	seen      map[string]reaction.Prior // ApplyMessage's priors; add puts every row it queues
}

// add queues one row and returns its id (the seq). id is the row's client_react_id (the op's own, or
// derived for the extra rows of a clear of everything), key its emoji (NULL when empty), amount the add's
// 1 or the clear's count. A rejected decision stores its code and no amount. rev stays NULL: log rows
// have no per-message revision. The effect is not stored (it only rides on the signal).
func (w *opWriter) add(it reaction.Item, id, key string, d reaction.Decision, amount int64) (int64, error) {
	if w.ord >= reaction.MaxRowsPerTx {
		return 0, fmt.Errorf("react op: more than %d rows in one transaction: %w", reaction.MaxRowsPerTx, appreaction.ErrBadRequest)
	}
	seq := w.base + int64(w.ord)
	w.ord++
	var k, code, count any
	if key != "" {
		k = key
	}
	stored := "" // the code column as priorsOf reads it back
	if d.Status == reaction.StatusOK {
		count = amount
	} else {
		code, stored = d.Code, d.Code
		amount = 0
	}
	w.batch.Queue(
		`INSERT INTO react_ops (id, user_id, device_id, client_react_id, conv_id, server_id, react_key, op, status, code, count)
		 VALUES ($11, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
		w.a.User, w.a.Device, id, w.conv, it.ServerID, k, it.Op.String(), string(d.Status), code, count, seq)
	// What priorsOf would read back for this row, so a later op with this id replays it.
	w.seen[id] = reaction.Prior{
		Item: reaction.Item{ClientReactID: id, ServerID: it.ServerID, ReactKey: key, Op: it.Op},
		Conv: w.conv, Status: d.Status, Code: stored, Seq: seq, Count: amount,
	}
	return seq, nil
}

// flush sends the queued rows in one round trip; the first failed INSERT fails the transaction.
func (w *opWriter) flush(ctx context.Context, tx pgx.Tx) error {
	n := w.batch.Len()
	if n == 0 {
		return nil
	}
	br := tx.SendBatch(ctx, &w.batch)
	for range n {
		if _, err := br.Exec(); err != nil {
			br.Close()
			return fmt.Errorf("react op: %w", err)
		}
	}
	return br.Close()
}
