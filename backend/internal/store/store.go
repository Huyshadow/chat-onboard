// Package store is the durable data plane in Postgres: the Conversation Log, the Dedupe
// window and the fencing check (artifact §2 nodes "Conversation Log" and "Dedupe window",
// §2b.5–6). Real Chat would use an LSM store like Scylla; Postgres keeps the same rules
// (one copy per message, (conv_id, seq) key, quorum-before-ACK ≈ commit-before-ACK) with
// infrastructure you already know.
package store

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/migrations"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ErrFenced means the writer's lease epoch is older than one already used for this
// partition: a newer Sequencer owns it now. The caller must stop writing for that partition.
var ErrFenced = errors.New("store: fenced by a newer epoch")

// ErrIDReused means a device reused one client_msg_id for a different conversation. That is
// a client bug; answering with the other conversation's ACK would corrupt the client's
// cursor for that conversation, so the request is refused instead.
var ErrIDReused = errors.New("store: client_msg_id already used in another conversation")

// Store is a connection pool. All methods are safe for concurrent use.
type Store struct {
	pool *pgxpool.Pool

	// SkipNotify leaves out Append's pg_notify. Running cores set it: they poll the durable
	// outbox (the sweeper). Every notifying commit otherwise takes
	// Postgres' global notification-queue lock; the default retains the LISTEN/NOTIFY lab.
	SkipNotify bool
}

// NewMessage is what the Sequencer asks the store to persist. Seq is already chosen by the
// Sequencer; Epoch and Partition are its proof of ownership for the fencing check.
type NewMessage struct {
	ConvID       int64
	Seq          int64
	Epoch        int64
	Partition    int
	SenderUser   string
	SenderDevice string
	ClientMsgID  string
	Body         string
	DevSeq       int64             // 0 = unchecked (legacy client)
	Inc          string            // client incarnation; DevSeq is counted per incarnation
	Attachment   *proto.Attachment // already checked by AttachmentFor; nil = text only
	Kind         string            // "" = normal message, proto.KindRecall = recall of RefSeq (ZL-M4)
	RefSeq       int64
	Sealed       []byte // ZL-M7: E2EE content; Body is "" then
}

// OutOfOrderError means the message's DevSeq is not the next one expected for its
// (user, device, conversation). Nothing was written. Expect tells the client where to resume.
type OutOfOrderError struct {
	Expect int64
}

// Error makes OutOfOrderError an error.
func (e *OutOfOrderError) Error() string {
	return fmt.Sprintf("store: out of order, expected dev_seq %d", e.Expect)
}

// Open connects a pool and pings it, so a wrong URL fails at startup, not on the first SEND.
func Open(ctx context.Context, url string) (*Store, error) {
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return &Store{pool: pool}, nil
}

// WithPoolMax returns url with pgx's pool_max_conns set to n (0 leaves pgx's default,
// max(4, NumCPU)). The pool size is the "L" of Little's Law (ZL-M7 A4): at λ commits per second
// that each hold a connection for W, the pool needs λ×W connections, and beyond that requests
// queue inside Acquire, which PoolStats makes visible.
func WithPoolMax(url string, n int) string {
	if n <= 0 {
		return url
	}
	base, query, _ := strings.Cut(url, "?")
	param := "pool_max_conns=" + strconv.Itoa(n)
	if query == "" {
		return base + "?" + param
	}
	return base + "?" + param + "&" + query
}

// PoolStats is the pool's saturation, published on /debug/vars as "pg_pool" (ZL-M7 A4):
// acquired vs max is utilisation; empty_acquires counts requests that found no free connection
// and had to wait, and empty_wait_ms is how long they waited in total. A rising wait with a flat
// commit rate is the signature of a slow query eating the pool.
func (s *Store) PoolStats() map[string]any {
	st := s.pool.Stat()
	return map[string]any{
		"max":            st.MaxConns(),
		"acquired":       st.AcquiredConns(),
		"idle":           st.IdleConns(),
		"total":          st.TotalConns(),
		"acquires":       st.AcquireCount(),
		"empty_acquires": st.EmptyAcquireCount(),
		"empty_wait_ms":  st.EmptyAcquireWaitTime().Milliseconds(),
		"canceled":       st.CanceledAcquireCount(),
	}
}

// Ping checks that Postgres answers (the core's readiness check, ZL-M6).
func (s *Store) Ping(ctx context.Context) error { return s.pool.Ping(ctx) }

// Close releases all pooled connections.
func (s *Store) Close() { s.pool.Close() }

// Migrate applies the embedded schema. It is idempotent, so `chat migrate` is safe to rerun.
func (s *Store) Migrate(ctx context.Context) error {
	_, err := s.pool.Exec(ctx, migrations.SQL)
	return err
}

// IsMember answers the Router's authorize question: may this user write to / read this conv?
// Every request path checks it, because the client is never trusted with access decisions.
// Someone who left (left_at set) keeps their row (and reactions), but loses access.
func (s *Store) IsMember(ctx context.Context, convID int64, user string) (bool, error) {
	var ok bool
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM conv_members WHERE conv_id = $1 AND user_id = $2 AND left_at IS NULL)`,
		convID, user).Scan(&ok)
	return ok, err
}

// Members lists who should receive a message in conv (input to Fan-out). Real systems
// cache this and invalidate on a membership event (Kafka topic group.membership in §2b.3).
// Someone who left keeps their row (and reactions), but loses access: they are not listed.
func (s *Store) Members(ctx context.Context, convID int64) ([]string, error) {
	rows, err := s.pool.Query(ctx, `SELECT user_id FROM conv_members WHERE conv_id = $1 AND left_at IS NULL`, convID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// MaxSeq returns the highest seq written for conv (0 if none). The Sequencer calls it when it
// first touches a conversation after taking a partition: the Log, not memory, is the source
// of truth for "where did the previous owner stop?"
func (s *Store) MaxSeq(ctx context.Context, convID int64) (int64, error) {
	var n int64
	err := s.pool.QueryRow(ctx,
		`SELECT COALESCE(MAX(seq), 0) FROM messages WHERE conv_id = $1`, convID).Scan(&n)
	return n, err
}

// msgColumns is the one column list scanMessage reads, used by every query that returns
// messages. Queries that join the outbox select its keys in a derived table (no created_at of its
// own), so these unqualified names stay unambiguous; a third, hand-qualified copy of this list
// used to mean a new column was three edits and a runtime scan error if one was missed.
const msgColumns = `conv_id, seq, server_msg_id, sender_user, sender_device, body, created_at, attachment,
	kind, COALESCE(ref_seq, 0), recalled_at IS NOT NULL, sealed`

// collectMessages scans every row of a msgColumns query.
func collectMessages(rows pgx.Rows) ([]proto.Message, error) {
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (proto.Message, error) { return scanMessage(r) })
}

// scanMessage turns one row (in msgColumns order) into the wire Message. A NULL attachment
// leaves Message.Attachment nil and kind 'msg' becomes "", so a normal text message encodes
// exactly as it did in v1.
func scanMessage(row pgx.Row) (proto.Message, error) { return scanMessageWith(row) }

// scanMessageWith is scanMessage for a query that selects extra columns after msgColumns (the
// outbox queries add event_seq and the lease token); extra are the Scan destinations for them.
func scanMessageWith(row pgx.Row, extra ...any) (proto.Message, error) {
	var m proto.Message
	var id uuid.UUID
	var at time.Time
	var kind string
	dest := append([]any{&m.ConvID, &m.Seq, &id, &m.Sender, &m.SenderDevice, &m.Body, &at, &m.Attachment,
		&kind, &m.RefSeq, &m.Recalled, &m.Sealed}, extra...)
	err := row.Scan(dest...)
	m.ServerMsgID = id.String()
	m.TS = at.UnixMilli()
	if kind != kindMsg {
		m.Kind = kind
	}
	return m, err
}

// Append persists one message in a single transaction, and returns (message, duplicate, error).
// Order matters:
//
//  0. Register (ZL-M9). Make sure the sender's user and device rows exist, and refuse a disabled
//     user or a revoked device (ErrUserDisabled / ErrDeviceRevoked). It comes before dedupe on
//     purpose: a revoked device retrying a message that already committed must be refused, not
//     handed the old ACK, or a revoked device would keep talking to the server. It also has to
//     precede the insert, whose foreign key needs the device row.
//  1. Dedupe. If (user, device, client_msg_id) already exists this is a retry: return
//     the original row with dup=true, so the client gets the same seq and server id as the
//     first time. If that row belongs to another conversation, return ErrIDReused.
//  2. Device order (ZL-M2). If DevSeq > 0 it must be last+1 for (user, device, inc, conv),
//     else OutOfOrderError. This runs AFTER dedupe on purpose: a retry of a committed message
//     has an old DevSeq and must get its original ACK back, not an "out of order" refusal.
//     Within one core the Sequencer's per-conv mutex serializes this check with the insert.
//     Across cores (an old and a new owner during a handover) that mutex doesn't exist, so the
//     partial UNIQUE index on dev_seq is the real guarantee: a second message with the same
//     number fails the INSERT.
//     2b. Recall rules (ZL-M4): a recall locks its target and checks it (lockRecallable);
//     after the insert, the target is blanked (blankRecalled).
//  3. Fencing. UPDATE partition_epoch to our epoch only if no higher epoch was seen. Zero
//     rows updated means a newer owner exists, so return ErrFenced. The UPDATE also takes a
//     row lock, so an old and a new owner can't both pass the check in the same instant:
//     the second waits, then sees the new epoch.
//  4. Insert with a UUIDv7 server id (time-ordered, like a Snowflake id). A recall then blanks
//     its target and writes its audit record (ZL-M4, ZL-M7).
//  5. Event (ZL-M9). Write the message_created row of observation_events, numbered by the
//     conversation's counter, and return that number as Message.EventSeq. It is taken here, inside
//     the transaction, so a failure anywhere after it rolls the number back and the log has no gap.
//  6. Outbox row (ZL-M2), so the commit also records "this still has to be fanned out".
//  7. Optional pg_notify, which Postgres delivers only if the transaction commits.
//
// A dedupe hit (step 1) returns the original message with its original EventSeq.
//
// Only after COMMIT returns does the caller ACK. That is "persist before ACK" (§4 detail 3).
func (s *Store) Append(ctx context.Context, m NewMessage) (proto.Message, bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return proto.Message{}, false, err
	}
	defer tx.Rollback(ctx)

	if err := register(ctx, tx, m.SenderUser, m.SenderDevice, m.ConvID); err != nil {
		return proto.Message{}, false, err
	}

	if existing, found, err := findDuplicate(ctx, tx, m); err != nil {
		return proto.Message{}, false, err
	} else if found {
		return existing, true, nil
	}

	if m.DevSeq > 0 {
		var last int64
		if err := tx.QueryRow(ctx,
			`SELECT COALESCE(MAX(dev_seq), 0) FROM messages
			 WHERE sender_user = $1 AND sender_device = $2 AND inc = $3 AND conv_id = $4 AND dev_seq > 0`,
			m.SenderUser, m.SenderDevice, m.Inc, m.ConvID).Scan(&last); err != nil {
			return proto.Message{}, false, err
		}
		if m.DevSeq != last+1 {
			return proto.Message{}, false, &OutOfOrderError{Expect: last + 1}
		}
	}

	if m.Kind == proto.KindRecall {
		if err := lockRecallable(ctx, tx, m); errors.Is(err, ErrNotAllowed) {
			// A racing copy of this same recall may have committed while we waited on the
			// lock; this fresh statement sees it, and that is a duplicate ACK, not a refusal.
			if existing, found, derr := findDuplicate(ctx, tx, m); derr != nil {
				return proto.Message{}, false, derr
			} else if found {
				return existing, true, nil
			}
			return proto.Message{}, false, err
		} else if err != nil {
			return proto.Message{}, false, err
		}
	}

	tag, err := tx.Exec(ctx,
		`UPDATE partition_epoch SET epoch = $2 WHERE partition = $1 AND epoch <= $2`,
		m.Partition, m.Epoch)
	if err != nil {
		return proto.Message{}, false, err
	}
	if tag.RowsAffected() == 0 {
		return proto.Message{}, false, ErrFenced
	}

	id, err := uuid.NewV7()
	if err != nil {
		return proto.Message{}, false, err
	}
	// media_id is copied out of the attachment into its own column so CanReadMedia can find
	// "messages that reference this file" through an index (ZL-M3).
	var mediaID any
	if m.Attachment != nil {
		mediaID = m.Attachment.MediaID
	}
	var refSeq any
	if m.RefSeq > 0 {
		refSeq = m.RefSeq
	}
	out, err := scanMessage(tx.QueryRow(ctx,
		`INSERT INTO messages (conv_id, seq, server_msg_id, sender_user, sender_device,
		                       client_msg_id, body, epoch, dev_seq, inc, media_id, attachment, kind, ref_seq, sealed)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
		 RETURNING `+msgColumns,
		m.ConvID, m.Seq, id, m.SenderUser, m.SenderDevice, m.ClientMsgID, m.Body, m.Epoch, m.DevSeq, m.Inc,
		mediaID, m.Attachment, storedKind(m.Kind), refSeq, m.Sealed))
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.ConstraintName == "messages_recall_once" {
		return proto.Message{}, false, ErrNotAllowed
	}
	if err != nil {
		return proto.Message{}, false, err
	}
	if m.Kind == proto.KindRecall {
		if err := blankRecalled(ctx, tx, m); err != nil {
			return proto.Message{}, false, err
		}
		// ZL-M7 A8: the recall's audit record commits or rolls back with the recall. Lock order
		// is partition row (above) then the audit lock, and nothing holding the audit lock ever
		// waits for a partition row, so the two can't deadlock.
		if err := appendAudit(ctx, tx, AuditEvent{ActorUser: m.SenderUser, ActorDevice: m.SenderDevice,
			Action: "message.recall", Object: recallObject(m.ConvID, m.RefSeq), Outcome: "allow"}); err != nil {
			return proto.Message{}, false, err
		}
	}
	if out.EventSeq, err = appendCreatedEvent(ctx, tx, m); err != nil {
		return proto.Message{}, false, err
	}
	// The outbox row is keyed by the event, not the message (ZL-M9): a later reaction on this
	// message gets its own row instead of colliding with this one.
	if _, err := tx.Exec(ctx, `INSERT INTO outbox (conv_id, seq, event_seq) VALUES ($1, $2, $3)`,
		m.ConvID, m.Seq, out.EventSeq); err != nil {
		return proto.Message{}, false, err
	}
	// Wake every core's sweeper (ZL-M2b). Postgres queues the notification inside the
	// transaction and delivers it only on COMMIT, so a rolled-back message wakes nobody.
	if !s.SkipNotify {
		payload := strconv.FormatInt(m.ConvID, 10) + ":" + strconv.FormatInt(out.EventSeq, 10)
		if _, err := tx.Exec(ctx, `SELECT pg_notify($1, $2)`, OutboxChannel, payload); err != nil {
			return proto.Message{}, false, err
		}
	}
	return out, false, tx.Commit(ctx)
}

// findDuplicate looks up an earlier message with the same (sender_user, sender_device,
// client_msg_id) inside tx, so a retry gets the original back. The same key already used in a
// different conversation is ErrIDReused. The original's EventSeq is read back from its event row. Append calls it twice for recalls: up front, and again
// after a refused lock, because a concurrent copy may have committed in between.
func findDuplicate(ctx context.Context, tx pgx.Tx, m NewMessage) (proto.Message, bool, error) {
	existing, err := scanMessage(tx.QueryRow(ctx,
		`SELECT `+msgColumns+` FROM messages
		 WHERE sender_user = $1 AND sender_device = $2 AND client_msg_id = $3`,
		m.SenderUser, m.SenderDevice, m.ClientMsgID))
	if errors.Is(err, pgx.ErrNoRows) {
		return proto.Message{}, false, nil
	}
	if err != nil {
		return proto.Message{}, false, err
	}
	if existing.ConvID != m.ConvID {
		return proto.Message{}, false, ErrIDReused
	}
	// The retry must see the same event_seq as the first ACK. A message with no event (written
	// by a binary that predates ZL-M9 and not yet backfilled) keeps EventSeq 0 rather than failing
	// the retry forever; `chat migrate` gives it one.
	err = tx.QueryRow(ctx,
		`SELECT event_seq FROM observation_events
		 WHERE conv_id = $1 AND message_seq = $2 AND kind = 'message_created'`,
		existing.ConvID, existing.Seq).Scan(&existing.EventSeq)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return proto.Message{}, false, err
	}
	return existing, true, nil
}

// OutboxChannel is the LISTEN/NOTIFY channel that announces new outbox rows.
const OutboxChannel = "outbox"

// Listen holds one connection in LISTEN on channel and calls fn with each notification's
// payload until ctx ends (returns nil) or the connection fails (returns the error, so the
// caller can reconnect). onReady is called once LISTEN is active; tests use it to avoid racing
// the first notification.
//
// The connection is taken out of the pool for good (Hijack): a LISTENing connection keeps
// receiving notifications, and handing it back to the pool would let a random query later
// inherit that subscription.
//
// NOTIFY is fire-and-forget: a notification sent while this listener is reconnecting is simply
// lost. That's why it only WAKES the sweeper early; the periodic poll is still the guarantee.
func (s *Store) Listen(ctx context.Context, channel string, onReady func(), fn func(payload string)) error {
	pc, err := s.pool.Acquire(ctx)
	if err != nil {
		return err
	}
	conn := pc.Hijack()
	defer conn.Close(context.Background())
	if _, err := conn.Exec(ctx, "LISTEN "+pgx.Identifier{channel}.Sanitize()); err != nil {
		return err
	}
	if onReady != nil {
		onReady()
	}
	for {
		n, err := conn.WaitForNotification(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		fn(n.Payload)
	}
}

// DoneOutbox deletes the outbox row once fan-out for (conv, eventSeq) succeeded. Deleting a row
// that is already gone (the sweeper got there first, or a retry re-ran fan-out) is a no-op. It
// does not check the lease token: the fast path just delivered the event, so the row is done
// whoever holds a lease on it.
func (s *Store) DoneOutbox(ctx context.Context, convID, eventSeq int64) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM outbox WHERE conv_id = $1 AND event_seq = $2`, convID, eventSeq)
	return err
}

// OutboxLease is how long a sweeper owns the rows it claimed. It has to outlast one fan-out
// batch; if the sweeper dies, the rows become claimable again when it passes.
const OutboxLease = 30 * time.Second

// maxLastError caps the text kept in outbox.last_error so one huge error can't bloat the row.
const maxLastError = 500

// claimed is one outbox row a sweeper holds a lease on: the message to deliver plus the token
// that proves the lease at delete time.
type claimed struct {
	msg      proto.Message
	eventSeq int64
	token    uuid.UUID
}

// ClaimStale is the relay's unit of work. It:
//
//  1. claims up to limit outbox rows older than olderThan (their core had that long to fan out
//     and didn't, so we assume it died) in ONE short statement: it stamps each row with
//     locked_until = now + OutboxLease and a fresh lock_token, and commits,
//  2. calls fn for each message with NO transaction open,
//  3. per row, deletes it if fn succeeded, or records the failure and backs it off.
//
// Why a lease and not one long transaction (the earlier design): the transaction held row locks
// and a pooled connection for as long as the slowest fan-out took, so a stuck Redis could starve
// the pool. A lease holds nothing: FOR UPDATE SKIP LOCKED only protects the claim statement, and
// from then on locked_until keeps other sweepers away, so two cores still split the backlog
// instead of both delivering it.
//
// At-least-once still holds. If this process dies after the claim, locked_until passes and the
// row is claimed again. The token is what makes a slow sweeper safe: its DELETE and failure
// UPDATE both say "AND lock_token = $token", so after another sweeper reclaimed the row (a new
// token) they match nothing and cannot undo that claim.
//
// Returns how many rows were delivered and deleted by this call.
func (s *Store) ClaimStale(ctx context.Context, olderThan time.Duration, limit int, fn func(proto.Message) error) (int, error) {
	rows, err := s.pool.Query(ctx,
		`WITH claimed AS (
		     UPDATE outbox
		        SET locked_until = clock_timestamp() + make_interval(secs => $3),
		            lock_token   = gen_random_uuid()
		      WHERE (conv_id, event_seq) IN (
		            SELECT conv_id, event_seq FROM outbox
		             WHERE created_at < now() - make_interval(secs => $1)
		               AND next_try <= now()
		               AND (locked_until IS NULL OR locked_until < now())
		             ORDER BY next_try
		             LIMIT $2
		               FOR UPDATE SKIP LOCKED)
		  RETURNING conv_id, seq, event_seq, lock_token, next_try)
		 SELECT `+msgColumns+`, c.event_seq, c.lock_token
		   FROM claimed c
		   JOIN messages USING (conv_id, seq)
		  ORDER BY c.next_try, conv_id, c.event_seq`,
		olderThan.Seconds(), limit, OutboxLease.Seconds())
	if err != nil {
		return 0, err
	}
	batch, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (claimed, error) {
		var c claimed
		var err error
		c.msg, err = scanMessageWith(r, &c.eventSeq, &c.token)
		// fan-out clears the row by (conv, event_seq), so the message must carry the row's own
		// event_seq, not one derived from its seq.
		c.msg.EventSeq = c.eventSeq
		return c, err
	})
	if err != nil {
		return 0, err
	}
	return s.deliverClaimed(ctx, batch, fn)
}

// deliverClaimed runs fn over claimed rows and settles each one under its token.
func (s *Store) deliverClaimed(ctx context.Context, batch []claimed, fn func(proto.Message) error) (int, error) {
	done := 0
	for _, c := range batch {
		if ferr := fn(c.msg); ferr != nil {
			// Back off this row (1s, 2s, … capped at 30s, plus up to 1s of jitter so rows that
			// failed together don't all come due together) so it can't hog the head of every
			// sweep while newer rows wait (review 2, finding #7). The lease is dropped so the
			// row is claimable as soon as next_try passes.
			msg := ferr.Error()
			if len(msg) > maxLastError {
				// Keep complete UTF-8 characters: splitting one makes Postgres reject the
				// settlement instead of releasing the lease and scheduling the retry.
				end := maxLastError
				for end > 0 && msg[end]&0xc0 == 0x80 {
					end--
				}
				msg = msg[:end]
			}
			if _, err := s.pool.Exec(ctx,
				`UPDATE outbox SET attempts = attempts + 1, last_error = $4,
				        locked_until = NULL, lock_token = NULL,
				        next_try = clock_timestamp() + make_interval(secs => LEAST(attempts + 1, 30))
				                   + random() * interval '1 second'
				  WHERE conv_id = $1 AND event_seq = $2 AND lock_token = $3`,
				c.msg.ConvID, c.eventSeq, c.token, msg); err != nil {
				return done, err
			}
			continue
		}
		tag, err := s.pool.Exec(ctx,
			`DELETE FROM outbox WHERE conv_id = $1 AND event_seq = $2 AND lock_token = $3`,
			c.msg.ConvID, c.eventSeq, c.token)
		if err != nil {
			return done, err
		}
		done += int(tag.RowsAffected())
	}
	return done, nil
}

// OutboxKey names one outbox row.
type OutboxKey struct{ ConvID, EventSeq int64 }

// OutboxPartition returns up to limit outbox rows of partition p as messages, ordered by
// (conv_id, event_seq), for inspection: tests and diagnostics read the outbox through it. No row
// locks, and attempts/next_try/the lease are ignored on purpose; they belong to the sweeper
// (ClaimStale).
func (s *Store) OutboxPartition(ctx context.Context, p, limit int) ([]proto.Message, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT `+msgColumns+`, o.event_seq
		   FROM (SELECT conv_id, seq, event_seq FROM outbox WHERE part = $1
		          ORDER BY conv_id, event_seq LIMIT $2) o
		   JOIN messages USING (conv_id, seq)
		  ORDER BY conv_id, o.event_seq`, p, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (proto.Message, error) {
		var ev int64
		m, err := scanMessageWith(r, &ev)
		m.EventSeq = ev
		return m, err
	})
}

// DeleteOutbox removes completed rows in one statement, after fan-out succeeds (OutboxBatcher
// batches the calls). Rows already gone are skipped, so a retry is harmless.
func (s *Store) DeleteOutbox(ctx context.Context, keys []OutboxKey) error {
	if len(keys) == 0 {
		return nil
	}
	convs := make([]int64, len(keys))
	evs := make([]int64, len(keys))
	for i, k := range keys {
		convs[i], evs[i] = k.ConvID, k.EventSeq
	}
	_, err := s.pool.Exec(ctx,
		`DELETE FROM outbox o USING unnest($1::bigint[], $2::bigint[]) AS k(conv_id, event_seq)
		  WHERE o.conv_id = k.conv_id AND o.event_seq = k.event_seq`, convs, evs)
	return err
}

// OutboxSize counts rows still waiting to be fanned out: the outbox_size gauge on /debug/vars.
// It grows while the sweeper cannot deliver, and drains once it can.
func (s *Store) OutboxSize(ctx context.Context) (int64, error) {
	var n int64
	err := s.pool.QueryRow(ctx, `SELECT count(*) FROM outbox`).Scan(&n)
	return n, err
}

// PartitionCount returns how many fencing rows partition_epoch has. It must equal
// sequencer.Partitions; the core checks that at startup (ZL-M6, audit A6), because the number 16
// lives in both Go and the SQL seed.
func (s *Store) PartitionCount(ctx context.Context) (int, error) {
	var n int
	err := s.pool.QueryRow(ctx, `SELECT count(*) FROM partition_epoch`).Scan(&n)
	return n, err
}

// PartitionEpoch returns the highest epoch Postgres has accepted for partition p. When a
// write is fenced, the Router passes this to Leases.Fenced so the Redis epoch counter can be
// moved past it (they drift apart if Redis loses data).
func (s *Store) PartitionEpoch(ctx context.Context, p int) (int64, error) {
	var e int64
	err := s.pool.QueryRow(ctx, `SELECT epoch FROM partition_epoch WHERE partition = $1`, p).Scan(&e)
	return e, err
}

// Range returns up to limit messages of conv with seq > fromSeq, oldest first: the read
// behind SYNC (edge ⑭). It touches exactly one conversation's index range, never a scan.
func (s *Store) Range(ctx context.Context, convID, fromSeq int64, limit int) ([]proto.Message, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT `+msgColumns+` FROM messages WHERE conv_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
		convID, fromSeq, limit)
	if err != nil {
		return nil, err
	}
	return collectMessages(rows)
}

// SendersIn lists, sorted, who sent normal messages in (from, to] of conv, other than except:
// the only people a receipt for that range concerns (spec decision 16). Recall rows are left
// out; the recalled original still counts, its sender may want to know it was seen before.
// One range scan on the primary key.
func (s *Store) SendersIn(ctx context.Context, convID, from, to int64, except string) ([]string, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT DISTINCT sender_user FROM messages
		  WHERE conv_id = $1 AND seq > $2 AND seq <= $3 AND kind = 'msg' AND sender_user <> $4
		  ORDER BY sender_user`, convID, from, to, except)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}
