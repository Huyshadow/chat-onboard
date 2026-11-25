// Package corewire is the core's composition root for the chat plane: it builds the use cases of
// core/application/chat from the legacy stores (Postgres, Redis, the Sequencer, the fan-out) and
// puts them behind the HTTP adapter. cmd/chat runs it, and so do the tests that need a real core.
// The bridges below shrink as each legacy package moves into core: R4 (sequencer, members), R5
// (fan-out, inbox, relay), R6a (media).
package corewire

import (
	"context"
	appfanout "github.com/huydang/backend/internal/core/application/fanout"
	"github.com/huydang/backend/internal/platform/snowflake"
	"net/http"
	"time"

	"github.com/huydang/backend/internal/core/adapters/filesystem"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	httpkeys "github.com/huydang/backend/internal/core/adapters/http/keys"
	httpmedia "github.com/huydang/backend/internal/core/adapters/http/media"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	redisadapter "github.com/huydang/backend/internal/core/adapters/redis"
	appaudit "github.com/huydang/backend/internal/core/application/audit"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	appconv "github.com/huydang/backend/internal/core/application/conversation"
	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	appidentity "github.com/huydang/backend/internal/core/application/identity"
	appmedia "github.com/huydang/backend/internal/core/application/media"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	goredis "github.com/redis/go-redis/v9"
)

// Config holds the core's dependencies. Node identifies this core in logs.
type Config struct {
	Node string
	// IDs mints server_id (Snowflake) on this core.
	IDs   *snowflake.Generator
	Store *postgres.Pool

	// Redis holds the inbox, the read cursors, the queue heads, the session registry and the CS
	// pub/sub channels.
	Redis *goredis.Client

	// Members answers the membership checks and names every chat's target devices. nil builds a
	// cache with appconv.DefaultTTL over Store (no listener: tests); main passes the listening one.
	Members *appconv.MembershipCache

	// Fanout tunes the fan-out worker (poll interval, batch, SYNC_NEEDED threshold); zero values
	// take its defaults.
	Fanout appfanout.Config

	// MaxReceipts bounds the receipt notifications running at once, in their own bulkhead. 0 means
	// appdelivery.DefaultMaxReceipts.
	MaxReceipts int

	// Cursors (ZL-M9 RC-15) makes the receipt cursors durable: every DELIVERED and READ is also
	// marked here and flushed to Postgres in batches, and history falls back to Postgres when Redis
	// has none. nil keeps receipts in Redis only.
	Cursors appchat.CursorSink

	// AuthSecret (ZL-M7 A9) makes the core refuse any call whose identity headers the CS did not
	// sign with it. nil keeps the trusting demo: anyone who reaches the port can claim any user.
	AuthSecret []byte
}

// Core is a wired chat plane: the HTTP handler, the fan-out worker, and what must outlive them.
type Core struct {
	h      *httpchat.Handler
	sched  *appdelivery.Scheduler
	worker *appfanout.Worker
}

// New wires the use cases from cfg and returns the core. Run must be started for messages to
// reach any queue.
func New(cfg Config) *Core {
	if cfg.Members == nil {
		cfg.Members = appconv.NewMembershipCache(cfg.Store, nil, appconv.DefaultTTL)
	}
	msgs := postgres.NewMessages(cfg.Store)
	inbox := redisadapter.NewInbox(cfg.Redis)
	recipients, pub := redisadapter.NewRecipients(cfg.Redis), redisadapter.NewPublisher(cfg.Redis)
	worker := appfanout.New(postgres.NewFanout(cfg.Store, cfg.Members.Devices),
		appdelivery.NewPusher(recipients, pub, redisadapter.NewHeads(cfg.Redis)), cfg.Fanout)
	sched := appdelivery.NewScheduler(appdelivery.SchedulerConfig{MaxReceipts: cfg.MaxReceipts})
	send := appchat.NewSendService(appchat.SendDeps{
		Members: cfg.Members, Modes: cfg.Store, Attachments: appmedia.NewAttachmentService(cfg.Store),
		IDs: cfg.IDs, Targets: cfg.Members, Store: msgs, Wake: worker,
	})
	sync := appchat.NewSyncService(appchat.SyncDeps{
		Members: cfg.Members, Queue: postgres.NewQueue(cfg.Store), History: msgs,
		Inbox: inbox, Stored: cfg.Store, Devices: cfg.Store,
	})
	sidebar := appchat.NewInboxService(inbox, cfg.Store)
	receipts := appchat.NewReceiptService(appchat.ReceiptDeps{
		Members: cfg.Members, LastIDs: msgs, Cursors: inbox, Senders: msgs,
		Persist: cfg.Cursors, Publisher: appdelivery.NewFanout(recipients, pub), Runner: sched, Metrics: receiptMetrics{},
	})
	return &Core{
		h: httpchat.New(httpchat.Config{Send: send, Sync: sync, Inbox: sidebar, Receipts: receipts,
			Background: sched, AuthSecret: cfg.AuthSecret}),
		sched: sched, worker: worker,
	}
}

// Handler is the core's chat HTTP API.
func (c *Core) Handler() http.Handler { return c.h.Handler() }

// Run runs the fan-out worker until ctx ends.
func (c *Core) Run(ctx context.Context) { c.worker.Run(ctx) }

// Wait blocks until background receipt jobs finish.
func (c *Core) Wait() { c.h.Wait() }

// Scheduler is the background bulkhead (metrics read it).
func (c *Core) Scheduler() *appdelivery.Scheduler { return c.sched }

// MediaConfig is the media service's wiring: metadata in Postgres, bytes in Dir (every core must
// share it), identity from the device token when AuthSecret is set.
type MediaConfig struct {
	Store      *postgres.Pool
	Dir        string
	AuthSecret []byte
}

// NewMedia wires the upload and download use cases behind the HTTP adapter: /media/*.
func NewMedia(cfg MediaConfig) http.Handler {
	blobs := filesystem.NewBlobs(cfg.Dir)
	return httpmedia.New(httpmedia.Config{
		Upload:     appmedia.NewUploadService(cfg.Store, blobs),
		Download:   appmedia.NewDownloadService(cfg.Store, blobs, auditor{appaudit.NewService(cfg.Store)}),
		AuthSecret: cfg.AuthSecret,
	}).Handler()
}

// NewMediaProcessor wires the media saga worker (ZL-M8): every core runs one; SKIP LOCKED shares
// the jobs without coordination.
func NewMediaProcessor(cfg MediaConfig) *appmedia.Processor {
	return appmedia.NewProcessor(cfg.Store, filesystem.NewScanner(cfg.Dir), filesystem.NewPreviewer(cfg.Dir))
}

// auditor bridges the media download use case to the audit trail (the two applications do not
// import each other).
type auditor struct{ svc *appaudit.Service }

func (a auditor) Audit(ctx context.Context, ev appmedia.AuditEvent) error {
	return a.svc.Record(ctx, appaudit.Event(ev))
}

// KeysConfig is the key directory's wiring: rows in Store, identity from the device token when
// AuthSecret is set.
type KeysConfig struct {
	Store      *postgres.Pool
	AuthSecret []byte
}

// NewKeys wires the key directory and mailbox behind the HTTP adapter: /keys/*.
func NewKeys(cfg KeysConfig) http.Handler {
	return httpkeys.New(httpkeys.Config{
		Keys:       appidentity.NewKeyService(cfg.Store, cfg.Store, cfg.Store),
		Mail:       appidentity.NewMailService(cfg.Store),
		AuthSecret: cfg.AuthSecret,
	}).Handler()
}

// receiptMetrics counts receipt events under the metric names the dashboards know.
type receiptMetrics struct{}

func (receiptMetrics) Shed()       { metrics.ReceiptsShed.Add(1) }
func (receiptMetrics) SenderLoad() { metrics.ReceiptSenderLoads.Add(1) }

// Members is the membership cache over st, invalidated by the conv_members NOTIFYs.
func Members(st *postgres.Pool, ttl time.Duration) *appconv.MembershipCache {
	return appconv.NewMembershipCache(st, postgres.NewMembershipEvents(st), ttl)
}
