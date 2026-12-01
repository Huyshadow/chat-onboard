// Package corewire is the core's composition root for the chat plane: it builds the use cases of
// core/application/chat from the legacy stores (Postgres, Redis, the Sequencer, the fan-out) and
// puts them behind the HTTP adapter. cmd/chat runs it, and so do the tests that need a real core.
// The bridges below shrink as each legacy package moves into core: R4 (sequencer, members), R5
// (fan-out, inbox, relay), R6a (media).
package corewire

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"sync"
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
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/platform/observability/trace"
	goredis "github.com/redis/go-redis/v9"
)

// Config holds the core's legacy dependencies. Node and Addr identify this core to other cores.
type Config struct {
	Node   string
	Addr   string
	Store  *postgres.Pool
	Seq    *appchat.Sequencer
	Leases *appchat.OwnershipManager

	// Frames is the react store. nil means Postgres over Store.
	Frames appreaction.FrameStore

	// Messages is the Conversation Log over Store. nil means postgres.NewMessages(Store); main
	// passes the one it built (with SkipNotify set) so the Sequencer and the core share it.
	Messages *postgres.Messages

	// Redis holds the inbox, the read cursors, the session registry and the CS pub/sub channels.
	Redis *goredis.Client

	// DoneOutbox accepts successful fast-path completions; nil uses an immediate store delete.
	DoneOutbox func(ctx context.Context, conv, serverID int64, kind string, rev int64) error

	// SkipFanout is a chaos switch (chat core --chaos-skip-fanout): commit and ACK as usual,
	// but never run the fast-path fan-out, exactly like a core that crashed right after its
	// ACK. Only the outbox sweeper can deliver those messages. Never set in normal runs.
	SkipFanout bool

	// Members answers the membership checks and the fan-out's member lists. nil means Store, which
	// asks Postgres every time; main passes the membership cache (ZL-M6 WP8).
	Members MemberSource

	// MaxFanouts bounds the background fan-outs running at once (ZL-M6, audit P5). 0 means
	// appdelivery.DefaultMaxFanouts.
	MaxFanouts int

	// MaxReceipts bounds the receipt notifications running at once, in their own bulkhead so
	// best-effort receipts can never take the slots (or the Postgres connections) that
	// messages need. 0 means appdelivery.DefaultMaxReceipts.
	MaxReceipts int

	// Cursors (ZL-M9 RC-15) makes the receipt cursors durable: every DELIVERED and READ is also
	// marked here and flushed to Postgres in batches, and SYNC falls back to Postgres when Redis
	// has none. nil keeps receipts in Redis only.
	Cursors appchat.CursorSink

	// AuthSecret (ZL-M7 A9) makes the core refuse any call whose identity headers the CS (or a
	// forwarding core) did not sign with it. nil keeps the trusting demo: anyone who reaches the
	// port can claim any user.
	AuthSecret []byte
}

// MemberSource is what the use cases ask about membership: "is this user in?" (SEND, SYNC,
// receipts) and "who is in?" (fan-out).
type MemberSource interface {
	appchat.Membership
	appdelivery.Members
}

// Core is a wired chat plane: the HTTP handler and what must outlive it.
type Core struct {
	h     *httpchat.Handler
	sched *appdelivery.Scheduler
	fan   *appdelivery.Fanout
}

// New wires the use cases from cfg and returns the core.
func New(cfg Config) *Core {
	if cfg.DoneOutbox == nil {
		cfg.DoneOutbox = cfg.Store.DoneOutbox
	}
	if cfg.Members == nil {
		cfg.Members = cfg.Store
	}
	if cfg.Messages == nil {
		cfg.Messages = postgres.NewMessages(cfg.Store)
	}
	inbox := redisadapter.NewInbox(cfg.Redis)
	fan := appdelivery.NewFanout(cfg.Members, redisadapter.NewRecipients(cfg.Redis), redisadapter.NewPublisher(cfg.Redis))
	sched := appdelivery.NewScheduler(fan, outboxDone(cfg.DoneOutbox), tracing{},
		appdelivery.SchedulerConfig{MaxFanouts: cfg.MaxFanouts, MaxReceipts: cfg.MaxReceipts, Skip: cfg.SkipFanout},
		schedulerMetrics{})
	send := appchat.NewSendBatchService(appchat.SendDeps{
		Node: cfg.Node, Members: cfg.Members, Modes: cfg.Store, Attachments: appmedia.NewAttachmentService(cfg.Store),
		Owners: cfg.Leases, Epochs: cfg.Store, Seq: cfg.Seq,
		Forward: httpchat.NewForwarder(cfg.Node, cfg.AuthSecret),
		Deliver: sched,
	})
	receipts := appchat.NewReceiptService(appchat.ReceiptDeps{
		Members: cfg.Members, Seqs: cfg.Messages, Cursors: inbox, Senders: cfg.Messages,
		Persist: cfg.Cursors, Publisher: fan, Runner: sched, Metrics: receiptMetrics{},
		Reads: cfg.Store, Pusher: fan,
	})
	if cfg.Frames == nil {
		cfg.Frames = postgres.NewFrames(cfg.Store)
	}
	frames := appreaction.NewService(appreaction.Deps{Store: cfg.Frames, Fanout: sched, Pusher: fan, Runner: sched})
	return &Core{
		h: httpchat.New(httpchat.Config{Send: send, Receipts: receipts, Frames: frames, Devices: appchat.NewDeviceService(cfg.Messages),
			Background: sched, AuthSecret: cfg.AuthSecret}),
		sched: sched, fan: fan,
	}
}

// Handler serves the chat API.
func (c *Core) Handler() http.Handler { return c.h.Handler() }

// Wait blocks until the background fan-outs of already-ACKed messages finish; see
// httpchat.Handler.Wait.
func (c *Core) Wait() { c.h.Wait() }

// Fanout exposes the core's fan-out so main can give the same instance to the sweeper.
func (c *Core) Fanout() *appdelivery.Fanout { return c.fan }

// Scheduler exposes the background pools, for the tests that fill them.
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

// DifferenceConfig is the wiring of the client-facing catch-up API (v1 getDifference and
// history): the update log, messages and durable cursors in Store, the live receipt cursors in
// Redis, membership from Members (nil: Store), identity from the device token when AuthSecret is
// set. PageUpdates, PageBytes, Rate, Burst and Now are test knobs; 0 / nil take the defaults.
type DifferenceConfig struct {
	Store       *postgres.Pool
	Redis       *goredis.Client
	Members     appchat.Membership
	AuthSecret  []byte
	PageUpdates int
	PageBytes   int
	Rate        float64
	Burst       int
	Now         func() time.Time
}

// NewDifference wires getDifference and history behind the HTTP adapter: GET /difference and
// GET /history on the core's public mux, next to /media.
func NewDifference(cfg DifferenceConfig) http.Handler {
	if cfg.Members == nil {
		cfg.Members = cfg.Store
	}
	svc := appchat.NewDifferenceService(appchat.DifferenceDeps{
		Log: cfg.Store, History: postgres.NewMessages(cfg.Store), Members: cfg.Members, Convs: cfg.Store,
		Live: redisadapter.NewInbox(cfg.Redis), Stored: cfg.Store,
		PageUpdates: cfg.PageUpdates, PageBytes: cfg.PageBytes,
		SizeOf: httpchat.UpdateSize, ReceiptSizeOf: httpchat.ReceiptSize,
	})
	return httpchat.NewDifference(httpchat.DifferenceConfig{Service: svc, AuthSecret: cfg.AuthSecret,
		Rate: cfg.Rate, Burst: cfg.Burst, Now: cfg.Now}).Handler()
}

// ReactsConfig is the react catalogue's wiring (v1, spec §6.5): reacts in Store, identity from
// the device token when AuthSecret is set. Dir is the media blob directory (custom react bytes).
type ReactsConfig struct {
	Store      *postgres.Pool
	Dir        string
	AuthSecret []byte
}

// MountReacts puts the catalogue routes (httpchat.ReactsRoutes) on mux, the core's public mux
// beside /media and /difference. Each route is mounted by method pattern so the CS-facing
// "POST /reacts" relay still reaches the chat API under "/".
func MountReacts(mux *http.ServeMux, cfg ReactsConfig) {
	blobs := filesystem.NewBlobs(cfg.Dir)
	media := reactMedia{st: cfg.Store, blobs: blobs, upload: appmedia.NewUploadService(cfg.Store, blobs)}
	h := httpchat.NewReacts(httpchat.ReactsConfig{
		Catalogue:  appreaction.NewCatalogueService(cfg.Store),
		Custom:     appreaction.NewCustomService(cfg.Store, media),
		AuthSecret: cfg.AuthSecret,
	}).Handler()
	for _, pattern := range httpchat.ReactsRoutes {
		mux.Handle(pattern, h)
	}
}

// reactMedia bridges the custom react use case to the media service (the two applications do not
// import each other): uploads are media rows, their bytes the blob files, and a GIF's still goes
// through the same chunked upload as any file, so it is hashed, assembled and scanned the same way.
type reactMedia struct {
	st     *postgres.Pool
	blobs  *filesystem.Blobs
	upload *appmedia.UploadService
}

func (m reactMedia) CustomMedia(ctx context.Context, id string) (appreaction.CustomMedia, error) {
	x, err := m.st.Media(ctx, id)
	if errors.Is(err, appmedia.ErrNoMedia) {
		return appreaction.CustomMedia{}, appreaction.ErrNoUpload
	}
	if err != nil {
		return appreaction.CustomMedia{}, err
	}
	return appreaction.CustomMedia{ID: x.ID, Owner: x.Owner, SHA256: x.SHA256, Size: x.Size,
		Complete: x.Complete, Rejected: x.State == appmedia.MediaRejected}, nil
}

func (m reactMedia) ReadMedia(_ context.Context, id string, limit int64) ([]byte, error) {
	f, _, err := m.blobs.Open(id)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, limit))
}

func (m reactMedia) PutStill(ctx context.Context, owner string, png []byte) (string, error) {
	c := appmedia.Caller{User: owner, Device: "server"}
	sum := sha256.Sum256(png)
	x, err := m.upload.Init(ctx, c, appmedia.InitInput{Size: int64(len(png)), SHA256: hex.EncodeToString(sum[:]),
		Mime: "image/png", Name: "still.png", Purpose: appmedia.PurposeReact})
	if err != nil {
		return "", err
	}
	if !x.Complete {
		for n := range appmedia.ChunkCount(x) {
			from := int64(n) * int64(x.ChunkSize)
			part := png[from : from+appmedia.ChunkLen(x, n)]
			ps := sha256.Sum256(part)
			if err := m.upload.PutChunk(ctx, c, x.ID, n, hex.EncodeToString(ps[:]), bytes.NewReader(part)); err != nil {
				return "", err
			}
		}
		if _, err := m.upload.Complete(ctx, c, x.ID); err != nil {
			return "", err
		}
	}
	return x.ID, nil
}

// NewUpdatePruner builds the update-log retention job (v1, spec §10 F6) over the Postgres store.
func NewUpdatePruner(st *postgres.Pool) *appchat.UpdatePruner {
	return appchat.NewUpdatePruner(st, time.Now)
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
func Members(st *postgres.Pool, ttl time.Duration) *appconv.MembershipCache {
	return appconv.NewMembershipCache(st, postgres.NewMembershipEvents(st), ttl)
}

// outboxDone adapts a completion function (the batcher's Enqueue, or an immediate delete) to
// appdelivery.OutboxCompletion.
type outboxDone func(ctx context.Context, conv, serverID int64, kind string, rev int64) error

func (f outboxDone) DoneOutbox(ctx context.Context, conv, serverID int64, kind string, rev int64) error {
	return f(ctx, conv, serverID, kind, rev)
}

// tracing carries the SEND's traceparent onto the detached background context.
type tracing struct{}

func (tracing) From(ctx context.Context) string { return trace.From(ctx) }
func (tracing) With(ctx context.Context, tp string) context.Context {
	return trace.With(ctx, tp)
}
func (tracing) ID(tp string) string { return trace.ID(tp) }

// schedulerMetrics counts fan-out work under the metric names the dashboards know.
type schedulerMetrics struct{}

func (schedulerMetrics) FanoutStarted() { metrics.FanoutInflight.Add(1) }
func (schedulerMetrics) FanoutFinished(took time.Duration) {
	metrics.ObserveFanout(took)
	metrics.FanoutInflight.Add(-1)
}
func (schedulerMetrics) Spilled() { metrics.FanoutSpilled.Add(1) }

// NewSweeper builds the outbox sweeper over the store and the core's fan-out.
func NewSweeper(st *postgres.Pool, fan *appdelivery.Fanout, staleAfter time.Duration) *appdelivery.Sweeper {
	return appdelivery.NewSweeper(st, fan, staleAfter)
}

// ListenOutbox keeps a LISTEN connection on the outbox channel open until ctx ends, waking sw on
// every commit notification and reconnecting after 1s if the connection drops. onReady (may be
// nil) is called the first time LISTEN is active. The poll (Sweeper.Run) is the guarantee; this
// only makes recovery faster.
func ListenOutbox(ctx context.Context, st *postgres.Pool, sw *appdelivery.Sweeper, onReady func()) {
	var once sync.Once
	ready := func() {
		if onReady != nil {
			once.Do(onReady)
		}
	}
	for ctx.Err() == nil {
		err := st.Listen(ctx, postgres.OutboxChannel, ready, func(string) { sw.Wake(ctx) })
		if ctx.Err() != nil {
			return
		}
		slog.Warn("outbox listener dropped; the poll still covers us, reconnecting", "err", err)
		select {
		case <-ctx.Done():
		case <-time.After(time.Second):
		}
	}
}
