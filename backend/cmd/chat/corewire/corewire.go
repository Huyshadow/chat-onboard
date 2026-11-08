// Package corewire is the core's composition root for the chat plane: it builds the use cases of
// core/application/chat from the legacy stores (Postgres, Redis, the Sequencer, the fan-out) and
// puts them behind the HTTP adapter. cmd/chat runs it, and so do the tests that need a real core.
// The bridges below shrink as each legacy package moves into core: R4 (sequencer, members), R5
// (fan-out, inbox, relay), R6a (media).
package corewire

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	redisadapter "github.com/huydang/backend/internal/core/adapters/redis"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	appconv "github.com/huydang/backend/internal/core/application/conversation"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/fanout"
	"github.com/huydang/backend/internal/inbox"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/store"
	goredis "github.com/redis/go-redis/v9"
)

// Config holds the core's legacy dependencies. Node and Addr identify this core to other cores.
type Config struct {
	Node   string
	Addr   string
	Store  *store.Store
	Seq    *appchat.Sequencer
	Leases *appchat.OwnershipManager
	Fanout *fanout.Fanout
	Inbox  *inbox.Inbox

	// DoneOutbox accepts successful fast-path completions; nil uses an immediate store delete.
	DoneOutbox func(context.Context, int64, int64) error

	// SkipFanout is a chaos switch (chat core --chaos-skip-fanout): commit and ACK as usual,
	// but never run the fast-path fan-out, exactly like a core that crashed right after its
	// ACK. Only the outbox sweeper can deliver those messages. Never set in normal runs.
	SkipFanout bool

	// Members answers the membership checks. nil means Store, which asks Postgres every time;
	// main passes the membership cache (internal/members, ZL-M6 WP8).
	Members appchat.Membership

	// MaxFanouts bounds the background fan-outs running at once (ZL-M6, audit P5). 0 means
	// httpchat.DefaultMaxFanouts.
	MaxFanouts int

	// MaxReceipts bounds the receipt notifications running at once, in their own bulkhead so
	// best-effort receipts can never take the slots (or the Postgres connections) that
	// messages need. 0 means httpchat.DefaultMaxReceipts.
	MaxReceipts int

	// AuthSecret (ZL-M7 A9) makes the core refuse any call whose identity headers the CS (or a
	// forwarding core) did not sign with it. nil keeps the trusting demo: anyone who reaches the
	// port can claim any user.
	AuthSecret []byte
}

// Core is a wired chat plane: the HTTP handler and what must outlive it.
type Core struct {
	h    *httpchat.Handler
	bulk *httpchat.Bulkheads
	fan  *fanout.Fanout
}

// New wires the use cases from cfg and returns the core.
func New(cfg Config) *Core {
	if cfg.DoneOutbox == nil {
		cfg.DoneOutbox = cfg.Store.DoneOutbox
	}
	if cfg.Members == nil {
		cfg.Members = cfg.Store
	}
	bulk := httpchat.NewBulkheads(cfg.MaxFanouts, cfg.MaxReceipts)
	send := appchat.NewSendService(appchat.SendDeps{
		Node: cfg.Node, Members: cfg.Members, Modes: cfg.Store, Attachments: attachments{cfg.Store},
		Owners: cfg.Leases, Epochs: cfg.Store, Seq: cfg.Seq,
		Forward: httpchat.NewForwarder(cfg.Node, cfg.AuthSecret),
		Deliver: bulk.Scheduler(func(ctx context.Context, m chat.Message) error {
			return cfg.Fanout.Deliver(ctx, httpchat.MessageToContract(m))
		}, cfg.DoneOutbox, cfg.SkipFanout),
	})
	sync := appchat.NewSyncService(appchat.SyncDeps{
		Members: cfg.Members, Primary: cfg.Store.Messages(),
		Inbox: inboxBridge{cfg.Inbox}, PageSize: proto.SyncPageSize,
	})
	sidebar := appchat.NewInboxService(inboxBridge{cfg.Inbox})
	receipts := appchat.NewReceiptService(appchat.ReceiptDeps{
		Members: cfg.Members, Seqs: cfg.Store, Cursors: inboxBridge{cfg.Inbox}, Senders: cfg.Store,
		Publisher: receiptsBridge{cfg.Fanout}, Runner: bulk, Metrics: receiptMetrics{},
	})
	return &Core{
		h: httpchat.New(httpchat.Config{Send: send, Sync: sync, Inbox: sidebar, Receipts: receipts,
			Bulkheads: bulk, AuthSecret: cfg.AuthSecret}),
		bulk: bulk, fan: cfg.Fanout,
	}
}

// Handler serves the chat API.
func (c *Core) Handler() http.Handler { return c.h.Handler() }

// Wait blocks until the background fan-outs of already-ACKed messages finish; see
// httpchat.Handler.Wait.
func (c *Core) Wait() { c.h.Wait() }

// Fanout exposes the core's fan-out so main can give the same instance to the sweeper.
func (c *Core) Fanout() *fanout.Fanout { return c.fan }

// Bulkheads exposes the background pools, for the tests that fill them.
func (c *Core) Bulkheads() *httpchat.Bulkheads { return c.bulk }

// attachments adapts the legacy store's attachment check to appchat.Attachments: the store
// speaks wire types and its own "unusable" error; the use case speaks domain ones.
type attachments struct{ st *store.Store }

func (a attachments) AttachmentFor(ctx context.Context, user string, claim chat.Attachment) (chat.Attachment, error) {
	out, err := a.st.AttachmentFor(ctx, user, proto.Attachment{MediaID: claim.MediaID, Name: claim.Name,
		Size: claim.Size, Mime: claim.Mime, SHA256: claim.SHA256})
	if errors.Is(err, store.ErrMediaUnusable) {
		return chat.Attachment{}, appchat.ErrAttachmentUnusable
	}
	if err != nil {
		return chat.Attachment{}, err
	}
	return chat.Attachment{MediaID: out.MediaID, Name: out.Name, Size: out.Size, Mime: out.Mime, SHA256: out.SHA256}, nil
}

// inboxBridge adapts the legacy Redis inbox, which speaks wire types, to appchat.InboxReader.
type inboxBridge struct{ ib *inbox.Inbox }

func (i inboxBridge) List(ctx context.Context, user string, limit int) ([]chat.InboxItem, error) {
	items, err := i.ib.List(ctx, user, limit)
	return httpchat.InboxItemsToDomain(items), err
}

func (i inboxBridge) Receipts(ctx context.Context, conv int64) ([]chat.ReceiptState, error) {
	rcpts, err := i.ib.Receipts(ctx, conv)
	return httpchat.ReceiptsToDomain(rcpts), err
}

// MoveReceipts and MarkRead make inboxBridge the appchat.Cursors adapter too, until R5 moves the
// inbox itself.
func (i inboxBridge) MoveReceipts(ctx context.Context, user string, conv, delivered, read int64) (appchat.CursorMove, error) {
	mv, err := i.ib.MoveReceipts(ctx, user, conv, delivered, read)
	return appchat.CursorMove(mv), err
}

func (i inboxBridge) MarkRead(ctx context.Context, user string, convID, seq int64) error {
	return i.ib.MarkRead(ctx, user, convID, seq)
}

// receiptsBridge adapts the fan-out's receipt publish to appchat.ReceiptPublisher.
type receiptsBridge struct{ f *fanout.Fanout }

func (p receiptsBridge) DeliverReceipt(ctx context.Context, rc chat.ReceiptState, users []string) error {
	return p.f.DeliverReceipt(ctx, httpchat.ReceiptToContract(rc), users)
}

// receiptMetrics counts receipt events under the metric names the dashboards know.
type receiptMetrics struct{}

func (receiptMetrics) Shed()       { metrics.ReceiptsShed.Add(1) }
func (receiptMetrics) SenderLoad() { metrics.ReceiptSenderLoads.Add(1) }

// RedisLeases is the ownership manager with leases and the live-core directory in Redis.
func RedisLeases(rdb *goredis.Client, node, addr string, onLost func(p int)) *appchat.OwnershipManager {
	b := redisadapter.NewLeases(rdb)
	return appchat.NewOwnership(node, addr, b, b, onLost)
}

// Members is the membership cache over st, invalidated by the conv_members NOTIFYs.
func Members(st *store.Store, ttl time.Duration) *appconv.MembershipCache {
	return appconv.NewMembershipCache(st, postgres.NewMembershipEvents(st.Pool), ttl)
}
