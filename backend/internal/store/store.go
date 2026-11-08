// Package store is the durable data plane in Postgres: the Conversation Log, the
// Dedupe window and the fencing check (artifact §2 nodes "Conversation Log" and "Dedupe window",
// §2b.5–6). Real Chat would use an LSM store like Scylla; Postgres keeps the same rules
// (one copy per message, (conv_id, seq) key, quorum-before-ACK ≈ commit-before-ACK) with
// infrastructure you already know.
package store

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/contract/proto"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Temporary aliases for the errors that moved to the domain; they go away in R7.
var (
	ErrFenced     = conversation.ErrFenced
	ErrIDReused   = chat.ErrIDReused
	ErrNotAllowed = chat.ErrNotAllowed
)

// Store is a connection pool. All methods are safe for concurrent use. The embedded Pool owns
// the connections and the schema/partition methods that moved to core/adapters/postgres; pool is
// the same pgx pool, kept for the repositories that have not moved yet.
type Store struct {
	*postgres.Pool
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
type OutOfOrderError = chat.OutOfOrderError

// Open connects a pool and pings it, so a wrong URL fails at startup, not on the first SEND.
func Open(ctx context.Context, url string) (*Store, error) {
	p, err := postgres.Open(ctx, url)
	if err != nil {
		return nil, err
	}
	return &Store{Pool: p, pool: p.LegacyPool()}, nil
}

// WithPoolMax returns url with pgx's pool_max_conns set to n (see postgres.WithPoolMax).
func WithPoolMax(url string, n int) string { return postgres.WithPoolMax(url, n) }

// Messages returns the Conversation Log over this store's pool. SkipNotify is read when it is
// called, not when the store was opened: cores and tests set it after Open.
func (s *Store) Messages() *postgres.Messages {
	m := postgres.NewMessages(s.Pool)
	m.SkipNotify = s.SkipNotify
	return m
}

// IsMember answers the Router's authorize question: may this user write to / read this conv?
// Every request path checks it, because the client is never trusted with access decisions.
func (s *Store) IsMember(ctx context.Context, convID int64, user string) (bool, error) {
	var ok bool
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM conv_members WHERE conv_id = $1 AND user_id = $2)`,
		convID, user).Scan(&ok)
	return ok, err
}

// Members lists who should receive a message in conv (input to Fan-out). Real systems
// cache this and invalidate on a membership event (Kafka topic group.membership in §2b.3).
func (s *Store) Members(ctx context.Context, convID int64) ([]string, error) {
	rows, err := s.pool.Query(ctx, `SELECT user_id FROM conv_members WHERE conv_id = $1`, convID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// MaxSeq returns the highest seq written for conv (0 if none); see postgres.Messages.MaxSeq.
func (s *Store) MaxSeq(ctx context.Context, convID int64) (int64, error) {
	return s.Messages().MaxSeq(ctx, convID)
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
func scanMessage(row pgx.Row) (proto.Message, error) {
	var m proto.Message
	var id uuid.UUID
	var at time.Time
	var kind string
	err := row.Scan(&m.ConvID, &m.Seq, &id, &m.Sender, &m.SenderDevice, &m.Body, &at, &m.Attachment,
		&kind, &m.RefSeq, &m.Recalled, &m.Sealed)
	m.ServerMsgID = id.String()
	m.TS = at.UnixMilli()
	if kind != kindMsg {
		m.Kind = kind
	}
	return m, err
}

// Append persists one message atomically (see postgres.Messages.Append for the four steps and
// their order) and returns (message, duplicate, error). It maps the legacy record to the domain
// one and the stored message back to the wire shape.
func (s *Store) Append(ctx context.Context, m NewMessage) (proto.Message, bool, error) {
	out, dup, err := s.Messages().Append(ctx, m.ToDomain())
	if err != nil {
		return proto.Message{}, false, err
	}
	return httpchat.MessageToContract(out), dup, nil
}

// ToDomain maps the legacy record to the domain NewMessage field for field. It is a temporary
// bridge for the store and sequencer wrappers and goes away with them.
func (m NewMessage) ToDomain() chat.NewMessage {
	var a *chat.Attachment
	if m.Attachment != nil {
		a = &chat.Attachment{MediaID: m.Attachment.MediaID, Name: m.Attachment.Name, Size: m.Attachment.Size,
			Mime: m.Attachment.Mime, SHA256: m.Attachment.SHA256}
	}
	return chat.NewMessage{ConvID: m.ConvID, Seq: m.Seq, Epoch: m.Epoch, Partition: m.Partition,
		SenderUser: m.SenderUser, SenderDevice: m.SenderDevice, ClientMsgID: m.ClientMsgID, Body: m.Body,
		DevSeq: m.DevSeq, Inc: m.Inc, Attachment: a, Kind: m.Kind, RefSeq: m.RefSeq, Sealed: m.Sealed}
}

// OutboxChannel is the LISTEN/NOTIFY channel that announces new outbox rows.
const OutboxChannel = postgres.OutboxChannel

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

// DoneOutbox deletes the outbox row once fan-out for (conv, seq) succeeded. Deleting a row
// that is already gone (the sweeper got there first, or a retry re-ran fan-out) is a no-op.
func (s *Store) DoneOutbox(ctx context.Context, convID, seq int64) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM outbox WHERE conv_id = $1 AND seq = $2`, convID, seq)
	return err
}

// ClaimStale is the relay's unit of work. In ONE transaction it:
//
//  1. locks up to limit outbox rows older than olderThan (their core had that long to fan out
//     and didn't, so we assume it died),
//  2. calls fn for each message,
//  3. deletes the rows whose fn succeeded, pushes failed ones later (attempts/next_try), and
//     commits.
//
// FOR UPDATE OF o SKIP LOCKED is what lets every core run a sweeper safely: a row locked by
// one sweeper is invisible to the others until that transaction ends, so two cores split the
// backlog instead of both delivering it. It is the same idea as partitions in a Kafka
// consumer group, done with row locks. If this process dies mid-sweep, the transaction rolls
// back, the locks vanish and the rows are swept again: at-least-once, never zero.
//
// Returns how many rows were delivered and deleted.
func (s *Store) ClaimStale(ctx context.Context, olderThan time.Duration, limit int, fn func(proto.Message) error) (int, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx,
		`SELECT `+msgColumns+`
		   FROM (SELECT conv_id, seq, next_try FROM outbox
		          WHERE created_at < now() - make_interval(secs => $1)
		            AND next_try <= now()
		          ORDER BY next_try
		          LIMIT $2
		            FOR UPDATE SKIP LOCKED) o
		   JOIN messages USING (conv_id, seq)
		  ORDER BY o.next_try`,
		olderThan.Seconds(), limit)
	if err != nil {
		return 0, err
	}
	msgs, err := collectMessages(rows)
	if err != nil {
		return 0, err
	}
	done := 0
	for _, m := range msgs {
		if fn(m) != nil {
			// Back off this row (1s, 2s, … capped at 30s) so it can't hog the head of every
			// sweep while newer rows wait (review 2, finding #7).
			if _, err := tx.Exec(ctx,
				`UPDATE outbox SET attempts = attempts + 1,
				        next_try = clock_timestamp() + make_interval(secs => LEAST(attempts + 1, 30))
				  WHERE conv_id = $1 AND seq = $2`, m.ConvID, m.Seq); err != nil {
				return 0, err
			}
			continue
		}
		if _, err := tx.Exec(ctx, `DELETE FROM outbox WHERE conv_id = $1 AND seq = $2`, m.ConvID, m.Seq); err != nil {
			return 0, err
		}
		done++
	}
	return done, tx.Commit(ctx)
}

// OutboxKey names one outbox row.
type OutboxKey struct{ ConvID, Seq int64 }

// OutboxPartition returns up to limit outbox rows of partition p as messages, ordered by
// (conv_id, seq), for inspection: tests and diagnostics read the outbox through it. No row
// locks, and attempts/next_try are ignored on purpose; they belong to the sweeper (ClaimStale).
func (s *Store) OutboxPartition(ctx context.Context, p, limit int) ([]proto.Message, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT `+msgColumns+`
		   FROM (SELECT conv_id, seq FROM outbox WHERE part = $1 ORDER BY conv_id, seq LIMIT $2) o
		   JOIN messages USING (conv_id, seq)
		  ORDER BY conv_id, seq`, p, limit)
	if err != nil {
		return nil, err
	}
	return collectMessages(rows)
}

// DeleteOutbox removes completed rows in one statement, after fan-out succeeds (OutboxBatcher
// batches the calls). Rows already gone are skipped, so a retry is harmless.
func (s *Store) DeleteOutbox(ctx context.Context, keys []OutboxKey) error {
	if len(keys) == 0 {
		return nil
	}
	convs := make([]int64, len(keys))
	seqs := make([]int64, len(keys))
	for i, k := range keys {
		convs[i], seqs[i] = k.ConvID, k.Seq
	}
	_, err := s.pool.Exec(ctx,
		`DELETE FROM outbox o USING unnest($1::bigint[], $2::bigint[]) AS k(conv_id, seq)
		  WHERE o.conv_id = k.conv_id AND o.seq = k.seq`, convs, seqs)
	return err
}

// OutboxSize counts rows still waiting to be fanned out: the outbox_size gauge on /debug/vars.
// It grows while the sweeper cannot deliver, and drains once it can.
func (s *Store) OutboxSize(ctx context.Context) (int64, error) {
	var n int64
	err := s.pool.QueryRow(ctx, `SELECT count(*) FROM outbox`).Scan(&n)
	return n, err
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
