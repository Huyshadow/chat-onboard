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

	"github.com/huydang/backend/internal/bus"
	"github.com/huydang/backend/internal/fanout"
	"github.com/huydang/backend/internal/inbox"
	"github.com/huydang/backend/internal/keys"
	"github.com/huydang/backend/internal/media"
	"github.com/huydang/backend/internal/members"
	"github.com/huydang/backend/internal/metrics"
	"github.com/huydang/backend/internal/registry"
	"github.com/huydang/backend/internal/relay"
	"github.com/huydang/backend/internal/router"
	"github.com/huydang/backend/internal/sequencer"
	"github.com/huydang/backend/internal/store"
)

// corePoolDefault is a core's Postgres pool when --pg-max-conns isn't given. pgx's own default,
// max(4, NumCPU), was 8 on the lab laptop: at 1000 users (`zalo sim`) a third of all acquires
// waited for a connection while Postgres sat at 34% CPU, and SEND p99 reached 500ms inside the
// core. 24 per core keeps three cores (72) under Postgres' default max_connections of 100, with
// room left for the sweeper's LISTEN, migrations and psql.
const corePoolDefault = 24

// runCore wires the message plane: Router + Sequencer + Leases + Fan-out, behind HTTP.
//
// Shutdown order matters, and each step waits for the previous one to really finish:
//  1. srv.Shutdown: stop accepting, wait for in-flight handlers (appends) to return.
//     ListenAndServe returns as soon as Shutdown STARTS, so we wait on a channel instead.
//  2. by mode, the sweeper or the pumps and delivery consumer stop, and so does the media saga
//     worker (ZL-M8; a step cut short is simply run again by another core), so none starts new work.
//  3. rt.Wait: background fan-outs of already-ACKed messages finish.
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
	mediaDir := fs.String("media-dir", env("ZALO_MEDIA", ".run/media"), "where uploaded file bytes live; every core must share it")
	busMode := fs.String("bus", "direct", "direct = fast-path fan-out + sweeper (ZL-M4); kafka = outbox pump → Kafka → zalo-delivery (ZL-M5)")
	kafka := kafkaFlags(fs)
	chaosPublish := fs.Bool("chaos-crash-after-publish", false, "demo only, kafka mode: exit right after a Kafka commit, before deleting the outbox rows")
	drainDelay := fs.Duration("drain-delay", defaultDrainDelay, "after SIGTERM, fail /readyz and keep serving this long before shutting down (ZL-M7)")
	leaseKind := fs.String("lease", "redis", "where partition leases live: redis, or etcd (Raft; ZL-M8)")
	etcdURL := fs.String("etcd", env("ZALO_ETCD", "http://127.0.0.1:52379"), "etcd client URL for --lease etcd")
	pgReplica := fs.String("pg-replica", env("ZALO_PG_REPLICA", ""), "read replica URL for SYNC pages (ZL-M8; read-your-writes checked against the primary)")
	pgMax := fs.Int("pg-max-conns", corePoolDefault, "Postgres pool size (0: pgx default max(4, NumCPU)); see pg_pool on /debug/vars (ZL-M7)")
	fs.Parse(args)
	if err := validateCoreFlags(*busMode, *chaosSkip, *chaosPublish); err != nil {
		return err
	}
	// From here on ctx is "SIGTERM + drain delay": every step of the shutdown order below starts
	// that much later, and `draining` fails /readyz in between (see drainAfter).
	ctx, draining := drainAfter(ctx, *drainDelay)
	if *advertise == "" {
		*advertise = advertiseFor(*listen)
	}
	setLogger(*node, "core")

	st, err := store.Open(ctx, store.WithPoolMax(pgURL(), *pgMax))
	if err != nil {
		return err
	}
	defer st.Close()
	metrics.Gauge("pg_pool", func() any { return st.PoolStats() })
	var replica *store.Store
	if *pgReplica != "" {
		if replica, err = store.Open(ctx, store.WithPoolMax(*pgReplica, *pgMax)); err != nil {
			return fmt.Errorf("read replica: %w", err)
		}
		defer replica.Close()
	}
	// Per-message NOTIFY serializes commits on Postgres' global notification lock.
	// Direct cores poll the durable outbox every 100ms; Kafka cores have their pumps.
	st.SkipNotify = true
	rdb := redisClient()
	defer rdb.Close()
	if n, err := st.PartitionCount(ctx); err != nil || n != sequencer.Partitions {
		return fmt.Errorf("partition_epoch has %d rows (err %v), the code expects %d: the schema and sequencer.Partitions disagree", n, err, sequencer.Partitions)
	}

	reg := registry.New(rdb)
	ib := inbox.New(rdb)
	seq := sequencer.New(st)
	var leases *sequencer.Leases
	switch *leaseKind {
	case "redis":
		leases = sequencer.NewLeases(rdb, *node, *advertise, seq.Forget)
	case "etcd":
		leases = sequencer.NewEtcdLeases(rdb, *etcdURL, *node, *advertise, seq.Forget)
	default:
		return fmt.Errorf("--lease must be redis or etcd, not %q", *leaseKind)
	}
	leases.Mode = *busMode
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
	mem := members.New(st, members.DefaultTTL)
	metrics.Gauge("members_loads", func() any { return mem.Loads() })
	fan := fanout.New(mem, reg, ib, rdb)
	cfg := router.Config{Node: *node, Addr: *advertise, Store: st, Seq: seq,
		Leases: leases, Fanout: fan, Inbox: ib, SkipFanout: *chaosSkip, Members: mem, AuthSecret: authSecret(), Replica: replica}
	if *busMode == "direct" {
		completed := store.NewOutboxBatcher(st)
		defer completed.Close()
		cfg.DoneOutbox = completed.Enqueue
	}
	var pumps *bus.Pumps
	if *busMode == "kafka" {
		k := kafka()
		pumps = bus.NewPumps(leases, st, func(p int) (bus.Producer, error) { return bus.NewKafkaProducer(k.brokers, k.topics, p) })
		if *chaosPublish {
			pumps.AfterPublish = crashAfterPublish
		}
		// Assign only when set: a nil *bus.Pumps stored in the interface would not be nil, and
		// the Router would think it is in kafka mode.
		cfg.Bus = pumps
	}
	rt := router.New(cfg)
	background, kafkaReady, err := startBackground(ctx, *busMode, st, mem, fan, seq, pumps, kafka())
	if err != nil {
		return err
	}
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
	if kafkaReady != nil {
		checks["kafka"] = kafkaReady
	}
	// One port, two APIs: /media/* is the media service (ZL-M3), everything else the chat API.
	// They share the process, not the code path: no file byte ever goes through the Router.
	mux := http.NewServeMux()
	mux.Handle("/", rt.Handler())
	mh := media.New(st, *mediaDir).WithAuth(authSecret()).Handler()
	// ZL-M8: every core runs a media saga worker; SKIP LOCKED shares the jobs without coordination.
	sagaDone := make(chan struct{})
	go func() {
		defer close(sagaDone)
		media.NewProcessor(st, *mediaDir).Run(ctx)
	}()
	mux.Handle("/media", mh)
	mux.Handle("/media/", mh)
	mux.Handle("/keys/", keys.New(st, authSecret()).Handler()) // E2EE key directory + mailbox (ZL-M7)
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

// validateCoreFlags refuses flag combinations that would silently do nothing (ZL-M6, audit A3):
// each chaos switch only exists in one bus mode, and a demo that "crashes after publish" in
// direct mode, or "skips fan-out" in kafka mode, would show nothing while claiming to.
func validateCoreFlags(bus string, chaosSkip, chaosPublish bool) error {
	switch {
	case bus != "direct" && bus != "kafka":
		return fmt.Errorf("--bus must be direct or kafka, not %q", bus)
	case chaosSkip && bus != "direct":
		return errors.New("--chaos-skip-fanout only exists in --bus direct (kafka mode has no fast-path fan-out to skip)")
	case chaosPublish && bus != "kafka":
		return errors.New("--chaos-crash-after-publish only exists in --bus kafka (direct mode never publishes to Kafka)")
	}
	return nil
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
// then the outbox sweeper (direct) or the pumps and the zalo-delivery consumer (kafka). The lease
// loop is NOT here: it must outlive the HTTP drain (see runCore). Wait on
// the returned group during shutdown, before releasing leases. In kafka mode it also returns the
// readiness check for the brokers.
func startBackground(ctx context.Context, mode string, st *store.Store, mem *members.Cache, fan *fanout.Fanout,
	seq *sequencer.Sequencer, pumps *bus.Pumps, k kafkaEnv) (*sync.WaitGroup, check, error) {
	var wg sync.WaitGroup
	wg.Go(func() { seq.RunEviction(ctx, 10*time.Minute) })
	wg.Go(func() { mem.Listen(ctx, nil) })
	if mode == "direct" {
		sweeper := relay.New(st, fan, relay.StaleAfter)
		if !st.SkipNotify {
			wg.Go(func() { sweeper.Listen(ctx, nil) })
		}
		wg.Go(func() { sweeper.Run(ctx) })
		return &wg, nil, nil
	}
	delivery, err := bus.NewDelivery(k.brokers, k.topics, fan, mem)
	if err != nil {
		return nil, nil, err
	}
	wg.Go(func() { pumps.Run(ctx) })
	wg.Go(func() { delivery.Run(ctx) })
	slog.Info("kafka mode: pumps and zalo-delivery consumer started", "brokers", k.brokers, "prefix", k.topics.Prefix)
	return &wg, delivery.Ping, nil
}

// crashAfterPublish is the --chaos-crash-after-publish hook: exit between the Kafka commit and
// the outbox DELETE, the dual-write gap (drill 4). The next owner republishes those rows.
func crashAfterPublish() error {
	slog.Warn("chaos: exiting after a Kafka commit, before DELETE; the next pump republishes these rows")
	exitProcess(3)
	return nil
}

// exitProcess is os.Exit behind a variable so a test can observe the chaos hook's exit code
// without killing the test binary.
var exitProcess = os.Exit
