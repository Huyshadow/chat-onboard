package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/huydang/backend/internal/bus"
	"github.com/huydang/backend/internal/fanout"
	"github.com/huydang/backend/internal/inbox"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/registry"
	"github.com/huydang/backend/internal/stats"
	"github.com/huydang/backend/internal/store"
	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kgo"
)

// defaultBrokers matches the compose kafka profile; ZALO_KAFKA overrides it.
const defaultBrokers = "localhost:59092,localhost:59093,localhost:59094"

// kafkaFlags adds --kafka and --topic-prefix to fs, which every Kafka-speaking role uses, and
// returns the function that reads them once fs is parsed: one place splits the broker list and
// builds the Topics, instead of one per role.
func kafkaFlags(fs *flag.FlagSet) func() kafkaEnv {
	brokers := fs.String("kafka", env("ZALO_KAFKA", defaultBrokers), "comma-separated Kafka brokers")
	prefix := fs.String("topic-prefix", "", "prefix for every topic, group and transactional id (tests use test.<n>.)")
	return func() kafkaEnv {
		return kafkaEnv{brokers: strings.Split(*brokers, ","), topics: bus.Topics{Prefix: *prefix}}
	}
}

// kafkaEnv is what every `zalo kafka` subcommand needs.
type kafkaEnv struct {
	brokers []string
	topics  bus.Topics
}

// runKafka dispatches `zalo kafka init|status|poison|dlq redrive|replay`.
func runKafka(ctx context.Context, args []string) error {
	const usage = "usage: zalo kafka init | status | poison [conv] | dlq redrive | replay --conv N [--since 10m] [--deliver]"
	if len(args) == 0 {
		return errors.New(usage)
	}
	sub, rest := args[0], args[1:]
	if sub == "dlq" {
		if len(rest) == 0 || rest[0] != "redrive" {
			return errors.New("usage: zalo kafka dlq redrive")
		}
		sub, rest = "redrive", rest[1:]
	}
	fs := flag.NewFlagSet("kafka "+sub, flag.ExitOnError)
	kafka := kafkaFlags(fs)
	conv := fs.Int64("conv", 0, "replay: the conversation")
	since := fs.Duration("since", 0, "replay: only records newer than this, e.g. 10m (0 = everything Kafka still keeps)")
	deliver := fs.Bool("deliver", false, "replay: fan each record out again (devices drop seqs they already have)")
	fs.Parse(rest)
	maxArgs := 0
	if sub == "poison" {
		maxArgs = 1
	}
	if fs.NArg() > maxArgs {
		return fmt.Errorf("unexpected argument %q: flags must come before it, because everything after the first non-flag is ignored (%s)", fs.Arg(maxArgs), usage)
	}
	k := kafka()
	switch sub {
	case "init":
		return k.init(ctx)
	case "status":
		return k.status(ctx)
	case "poison":
		return k.poison(ctx, fs.Arg(0))
	case "redrive":
		return k.redrive(ctx)
	case "replay":
		return k.replay(ctx, *conv, *since, *deliver)
	}
	return fmt.Errorf("unknown kafka command %q\n%s", sub, usage)
}

// admin opens an admin client; call the returned func to close it.
func (k kafkaEnv) admin() (*kadm.Client, func(), error) {
	cl, err := kgo.NewClient(kgo.SeedBrokers(k.brokers...))
	if err != nil {
		return nil, nil, err
	}
	return kadm.NewClient(cl), cl.Close, nil
}

// init creates the topics (idempotent).
func (k kafkaEnv) init(ctx context.Context) error {
	adm, done, err := k.admin()
	if err != nil {
		return err
	}
	defer done()
	if err := bus.Init(ctx, adm, k.topics); err != nil {
		return err
	}
	fmt.Println("topics ready:", k.topics.Committed(), k.topics.DLQ(), k.topics.Stats(), k.topics.DrillISR3())
	return nil
}

// status prints brokers, each msg.committed partition's leader/replicas/ISR, group lag,
// DLQ size and the outbox backlog: everything the drills ask you to watch.
func (k kafkaEnv) status(ctx context.Context) error {
	adm, done, err := k.admin()
	if err != nil {
		return err
	}
	defer done()
	md, err := adm.Metadata(ctx, k.topics.Committed())
	if err != nil {
		return err
	}
	var ids []int32
	for _, b := range md.Brokers {
		ids = append(ids, b.NodeID)
	}
	fmt.Printf("brokers alive: %v\n%s (leader / replicas / in-sync)\n", ids, k.topics.Committed())
	for _, p := range md.Topics[k.topics.Committed()].Partitions.Sorted() {
		fmt.Printf("  p%-2d leader %d  replicas %v  isr %v\n", p.Partition, p.Leader, p.Replicas, p.ISR)
	}
	k.printLag(ctx, adm)
	if from, to, err := bus.Bounds(ctx, adm, k.topics.DLQ()); err == nil {
		fmt.Printf("dlq records: %d\n", to[0]-from[0])
	}
	if st, err := store.Open(ctx, pgURL()); err == nil {
		n, _ := st.OutboxSize(ctx)
		fmt.Printf("outbox rows waiting: %d\n", n)
		st.Close()
	}
	return nil
}

// printLag prints state, member count and total lag of both consumer groups.
func (k kafkaEnv) printLag(ctx context.Context, adm *kadm.Client) {
	groups := []string{k.topics.Name(bus.GroupDelivery), k.topics.Name(bus.GroupStats)}
	lags, err := adm.Lag(ctx, groups...)
	if err != nil {
		fmt.Println("group lag: unavailable:", err)
		return
	}
	for _, g := range groups {
		l := lags[g]
		fmt.Printf("group %-14s state %-12s members %d  lag %d\n", g, l.State, len(l.Members), l.Lag.Total())
	}
}

// redrive moves the DLQ's records back onto msg.committed.
func (k kafkaEnv) redrive(ctx context.Context) error {
	n, err := bus.Redrive(ctx, k.brokers, k.topics)
	fmt.Printf("redrove %d record(s)\n", n)
	return err
}

// replay prints conv's records from Kafka and, with deliver, fans each out again.
func (k kafkaEnv) replay(ctx context.Context, conv int64, since time.Duration, deliver bool) error {
	if conv <= 0 {
		return errors.New("replay needs --conv N")
	}
	adm, done, err := k.admin()
	if err != nil {
		return err
	}
	defer done()
	fan, closeFan, err := k.fanoutFor(ctx, deliver)
	if err != nil {
		return err
	}
	defer closeFan()
	n, err := bus.Replay(ctx, k.brokers, adm, k.topics, conv, since, func(r *kgo.Record, m proto.Message) {
		fmt.Printf("p%d @%-6d conv %d #%d %s@%s: %s\n", r.Partition, r.Offset, m.ConvID, m.Seq, m.Sender, m.SenderDevice, m.Body)
		if fan != nil {
			if err := fan.Deliver(ctx, m); err != nil {
				fmt.Fprintln(os.Stderr, "  deliver failed:", err)
			}
		}
	})
	fmt.Printf("%d record(s)\n", n)
	return err
}

// fanoutFor builds a Fanout when deliver is set (nil otherwise), plus a close func.
func (k kafkaEnv) fanoutFor(ctx context.Context, deliver bool) (*fanout.Fanout, func(), error) {
	if !deliver {
		return nil, func() {}, nil
	}
	st, err := store.Open(ctx, pgURL())
	if err != nil {
		return nil, nil, err
	}
	rdb := redisClient()
	fan := fanout.New(st, registry.New(rdb), inbox.New(rdb), rdb)
	return fan, func() { rdb.Close(); st.Close() }, nil
}

// runStats is `zalo stats`: the conv.stats counter, printing each committed change.
func runStats(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("stats", flag.ExitOnError)
	kafka := kafkaFlags(fs)
	instance := fs.String("instance", strconv.Itoa(os.Getpid()), "unique per process (part of the transactional id)")
	fs.Parse(args)
	k := kafka()
	fmt.Println("zalo stats: counting", k.topics.Committed())
	return stats.Run(ctx, k.brokers, k.topics, *instance, func(changed []stats.Stat) {
		for _, s := range changed {
			fmt.Printf("conv %d: %d messages, %d recalls, last seq %d\n", s.ConvID, s.Messages, s.Recalls, s.LastSeq)
		}
	})
}
