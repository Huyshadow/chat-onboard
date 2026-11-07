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

// Range returns up to limit messages of conv with seq > fromSeq, oldest first: the read
// behind SYNC (edge ⑭); see postgres.Messages.Range. It stays here as a wire-typed bridge for the
// legacy callers.
func (s *Store) Range(ctx context.Context, convID, fromSeq int64, limit int) ([]proto.Message, error) {
	rows, err := s.Messages().Range(ctx, convID, fromSeq, limit)
	if err != nil {
		return nil, err
	}
	out := make([]proto.Message, len(rows))
	for i, m := range rows {
		out[i] = httpchat.MessageToContract(m)
	}
	return out, nil
}

// SendersIn lists, sorted, who sent normal messages in (from, to] of conv, other than except;
// see postgres.Messages.SendersIn.
func (s *Store) SendersIn(ctx context.Context, convID, from, to int64, except string) ([]string, error) {
	return s.Messages().SendersIn(ctx, convID, from, to, except)
}
