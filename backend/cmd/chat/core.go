package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	redisadapter "github.com/huydang/backend/internal/core/adapters/redis"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	appconv "github.com/huydang/backend/internal/core/application/conversation"
	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/domain/queue"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/platform/snowflake"
	goredis "github.com/redis/go-redis/v9"
)

// corePoolDefault is a core's Postgres pool when --pg-max-conns isn't given. pgx's own default,
// max(4, NumCPU), was 8 on the lab laptop: at 1000 users (`chat sim`) a third of all acquires
// waited for a connection while Postgres sat at 34% CPU, and SEND p99 reached 500ms inside the
// core. 24 per core keeps three cores (72) under Postgres' default max_connections of 100, with
// room left for the sweeper's LISTEN, migrations and psql.
const corePoolDefault = 24

// runCore wires the message plane: Router + Sequencer + Leases + Fan-out, behind HTTP.
//
// Shutdown order matters, and each step waits for the previous one to really finish:
//  1. srv.Shutdown: stop accepting, wait for in-flight handlers (appends) to return.
//     ListenAndServe returns as soon as Shutdown STARTS, so we wait on a channel instead.
//  2. the outbox sweeper stops, and so does the media saga worker (ZL-M8; a step cut short is
//     simply run again by another core), so none starts new work.
//  3. rt.Wait: background fan-outs of already-ACKed messages finish.
//     3b. the receipt-cursor flusher (ZL-M9) stops and writes what it holds. It has its own context
//     like the lease loop: handlers Mark cursors until step 1 is done, so a flusher stopped by
//     the signal's context would write its last batch while handlers could still add to it.
//  4. the lease loop stops, and Release gives the partitions back at once instead of after the
//     lease TTL. The lease loop has its OWN context (ZL-M6, audit shutdown (a)): until then it
//     shared the signal's context, so renewal stopped the instant SIGTERM arrived while step 1
//     could still be draining for up to 5s; a drain longer than the 3s TTL lost its leases
//     mid-flight, contradicting this very list. Fencing kept that safe, but not graceful.
func runCore(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("core", flag.ExitOnError)
	node := fs.String("node", "core-1", "node name")
	listen := fs.String("listen", "127.0.0.1:8001", "HTTP listen address (loopback by default; see README Known limits)")
	advertise := fs.String("advertise", "", "URL other cores use to reach this one (default http://<listen>, 127.0.0.1 for a bare :port)")
	chaosSkip := fs.Bool("chaos-skip-fanout", false, "demo only: ACK but never fan out, as if the core crashed right after COMMIT")
	mediaDir := fs.String("media-dir", env("CHAT_MEDIA", ".run/media"), "where uploaded file bytes live; every core must share it")
	drainDelay := fs.Duration("drain-delay", defaultDrainDelay, "after SIGTERM, fail /readyz and keep serving this long before shutting down (ZL-M7)")
	nodeIDFlag := fs.String("node-id", os.Getenv("CHAT_NODE_ID"), "Snowflake node id 0-15, unique per running core (default $CHAT_NODE_ID)")
	pgMax := fs.Int("pg-max-conns", corePoolDefault, "Postgres pool size (0: pgx default max(4, NumCPU)); see pg_pool on /debug/vars (ZL-M7)")
	fs.Parse(args)
	// From here on ctx is "SIGTERM + drain delay": every step of the shutdown order below starts
	// that much later, and `draining` fails /readyz in between (see drainAfter).
	ctx, draining := drainAfter(ctx, *drainDelay)
	if *advertise == "" {
		*advertise = advertiseFor(*listen)
	}
	setLogger(*node, "core")

	st, err := postgres.Open(ctx, postgres.WithPoolMax(pgURL(), *pgMax))
	if err != nil {
		return err
	}
	defer st.Close()
	metrics.Gauge("pg_pool", func() any { return st.PoolStats() })
	// Per-message NOTIFY serializes commits on Postgres' global notification lock.
	// Cores poll the durable outbox every 100ms instead.
	msgs := postgres.NewMessages(st)
	msgs.SkipNotify = true
	rdb, err := redisClient()
	if err != nil {
		return err
	}
	defer rdb.Close()
	ids, releaseNode, err := claimSnowflake(ctx, rdb, *nodeIDFlag, *node)
	if err != nil {
		return err
	}
	defer releaseNode()
	if n, err := st.PartitionCount(ctx); err != nil || n != queue.Partitions {
		return fmt.Errorf("fanout_partition has %d rows (err %v), the code expects %d: the schema and queue.Partitions disagree", n, err, queue.Partitions)
	}

	seq := appchat.NewSequencer(msgs)
	leases := corewire.RedisLeases(rdb, *node, *advertise, seq.Forget)
	if err := leases.Claim(ctx); err != nil {
		return err
	}
	leaseCtx, stopLeases := context.WithCancel(context.Background())
	leasesDone := make(chan struct{})
	go func() {
		defer close(leasesDone)
		leases.Run(leaseCtx)
	}()
	defer stopLeases()
	mem := corewire.Members(st, appconv.DefaultTTL)
	metrics.Gauge("members_loads", func() any { return mem.Loads() })
	// ZL-M9 RC-15: receipt cursors reach Postgres in batches, once a second, from this flusher.
	flusher := appchat.NewCursorFlusher(st, time.Second)
	cursorCtx, stopCursors := context.WithCancel(context.Background())
	cursorsDone := make(chan struct{})
	go func() {
		defer close(cursorsDone)
		flusher.Run(cursorCtx)
	}()
	defer stopCursors()
	cfg := corewire.Config{Node: *node, Addr: *advertise, Store: st, Messages: msgs, Seq: seq,
		Leases: leases, Redis: rdb, SkipFanout: *chaosSkip, Members: mem, AuthSecret: authSecret(), Cursors: flusher, IDs: ids}
	completed := postgres.NewOutboxBatcher(st)
	defer completed.Close()
	cfg.DoneOutbox = completed.Enqueue
	rt := corewire.New(cfg)
	background := startBackground(ctx, st, msgs.SkipNotify, mem, rt.Fanout(), seq)
	metrics.Gauge("partitions_owned", func() any { return len(leases.Held()) })
	metrics.Gauge("outbox_size", func() any {
		c, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		n, err := st.OutboxSize(c)
		if err != nil {
			return -1
		}
		return n
	})
	checks := map[string]check{"postgres": st.Ping, "redis": func(c context.Context) error { return rdb.Ping(c).Err() },
		"draining": draining}
	// One port, two APIs: /media/* is the media service (ZL-M3), everything else the chat API.
	// They share the process, not the code path: no file byte ever goes through the Router.
	mux := http.NewServeMux()
	mux.Handle("/", rt.Handler())
	mh := corewire.NewMedia(corewire.MediaConfig{Store: st, Dir: *mediaDir, AuthSecret: authSecret()})
	// ZL-M8: every core runs a media saga worker; SKIP LOCKED shares the jobs without coordination.
	sagaDone := make(chan struct{})
	go func() {
		defer close(sagaDone)
		corewire.NewMediaProcessor(corewire.MediaConfig{Store: st, Dir: *mediaDir}).Run(ctx)
	}()
	mux.Handle("/media", mh)
	mux.Handle("/media/", mh)
	mux.Handle("/keys/", corewire.NewKeys(corewire.KeysConfig{Store: st, AuthSecret: authSecret()})) // E2EE key directory + mailbox (ZL-M7)
	addOps(mux, checks)
	srv := newServer(*listen, mux)
	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		srv.Shutdown(sctx)
	}()
	slog.Info("core listening", "addr", *listen, "advertise", *advertise)
	if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	<-shutdownDone
	// No handler can Mark a cursor any more: stop the flusher, which writes a last batch.
	stopCursors()
	<-cursorsDone
	background.Wait()
	<-sagaDone
	rt.Wait()
	stopLeases()
	<-leasesDone
	// A deadline, because with Redis down Release would otherwise sit in go-redis's retries;
	// leases it fails to release simply expire by TTL.
	rctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	leases.Release(rctx)
	slog.Info("core stopped; leases released")
	return nil
}

// snowflakeTTL is how long a node-id claim lives without renewal: a crashed core's id is free
// again this long after it died.
const snowflakeTTL = 10 * time.Second

// claimSnowflake takes the node id in Redis for this core and keeps renewing it. A core that
// cannot claim its id, or loses it later, stops: two live cores with one id mint duplicate ids.
func claimSnowflake(ctx context.Context, rdb *goredis.Client, nodeIDText, holder string) (*snowflake.Generator, func(), error) {
	id, err := parseNodeID(nodeIDText)
	if err != nil {
		return nil, nil, err
	}
	claim := redisadapter.NewNodeClaim(rdb, snowflakeTTL)
	if err := claim.Claim(ctx, id, holder); err != nil {
		return nil, nil, fmt.Errorf("CHAT_NODE_ID=%d: %w", id, err)
	}
	gen, err := snowflake.New(id, time.Now)
	if err != nil {
		return nil, nil, err
	}
	renewCtx, stop := context.WithCancel(context.Background())
	go func() {
		t := time.NewTicker(snowflakeTTL / 3)
		defer t.Stop()
		for {
			select {
			case <-renewCtx.Done():
				return
			case <-t.C:
				if ok, err := claim.Renew(renewCtx, id, holder); err == nil && !ok {
					slog.Error("snowflake node id lost to another core; exiting", "node_id", id)
					os.Exit(1)
				}
			}
		}
	}()
	release := func() {
		stop()
		rctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		claim.Release(rctx, id, holder)
	}
	return gen, release, nil
}

// advertiseFor turns a listen address into the URL other cores dial. A bare ":8001" listens on
// every interface, and 127.0.0.1 is how a core on the same machine reaches it.
func advertiseFor(listen string) string {
	if strings.HasPrefix(listen, ":") {
		return "http://127.0.0.1" + listen
	}
	return "http://" + listen
}

// startBackground starts the loops that run beside the HTTP server: idle-counter eviction,
// membership cache invalidation, the outbox sweeper and the observation-event prune (RC-30). The lease loop is NOT here: it must
// outlive the HTTP drain (see runCore). Wait on the returned group during shutdown, before
// releasing leases.
func startBackground(ctx context.Context, st *postgres.Pool, skipNotify bool, mem *appconv.MembershipCache, fan *appdelivery.Fanout,
	seq *appchat.Sequencer) *sync.WaitGroup {
	var wg sync.WaitGroup
	wg.Go(func() { seq.RunEviction(ctx, 10*time.Minute) })
	wg.Go(func() { mem.Listen(ctx, nil) })
	sweeper := corewire.NewSweeper(st, fan, appdelivery.StaleAfter)
	if !skipNotify {
		wg.Go(func() { corewire.ListenOutbox(ctx, st, sweeper, nil) })
	}
	wg.Go(func() { sweeper.Run(ctx) })
	wg.Go(func() { corewire.NewEventPruner(st).Run(ctx) })
	return &wg
}
