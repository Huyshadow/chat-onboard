package main

import (
	"context"
	"fmt"
	"math/rand/v2"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/bus"
	"github.com/huydang/backend/internal/inbox"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/testenv"
	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kgo"
)

// kafkaPrefixed isolates env, creates this test's own topics under a random prefix via
// `zalo kafka init`, and deletes them afterwards, so the test never touches demo topics.
func kafkaPrefixed(t *testing.T) (prefix string, args []string, brokers []string) {
	t.Helper()
	brokers = testenv.Kafka(t)
	isolateEnv(t)
	prefix = fmt.Sprintf("test.cmd%d.", rand.Int64N(1<<40))
	args = []string{"--kafka", strings.Join(brokers, ","), "--topic-prefix", prefix}
	tp := bus.Topics{Prefix: prefix}
	t.Cleanup(func() {
		cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...))
		if err != nil {
			return
		}
		defer cl.Close()
		adm := kadm.NewClient(cl)
		adm.DeleteTopics(context.Background(), tp.Committed(), tp.DLQ(), tp.Stats(), tp.DrillISR3())
		adm.DeleteGroups(context.Background(), tp.Groups()...)
	})
	return
}

// TestRunKafkaUsageErrors: the dispatcher rejects an empty command line, `dlq` without
// `redrive`, an unknown subcommand and `replay` without --conv, all before touching Kafka (the
// brokers here are a closed port), each telling the operator what to type instead.
func TestRunKafkaUsageErrors(t *testing.T) {
	ctx := context.Background()
	dead := []string{"--kafka", "127.0.0.1:1"}
	for name, c := range map[string]struct {
		args []string
		want string
	}{
		"empty":        {nil, "usage: zalo kafka init"},
		"dlq alone":    {[]string{"dlq"}, "usage: zalo kafka dlq redrive"},
		"dlq other":    {[]string{"dlq", "purge"}, "usage: zalo kafka dlq redrive"},
		"unknown":      {append([]string{"bogus"}, dead...), `unknown kafka command "bogus"`},
		"replay no id": {append([]string{"replay"}, dead...), "replay needs --conv N"},
		"replay <= 0":  {append([]string{"replay", "--conv", "-3"}, dead...), "replay needs --conv N"},
	} {
		if err := runKafka(ctx, c.args); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: err = %v, want %q", name, err, c.want)
		}
	}
}

// TestFanoutForOnlyWhenAsked: replay without --deliver must not open Postgres or Redis (it is
// a read-only inspection); with --deliver it returns a working Fanout, and with Postgres down
// it fails instead of printing records it then silently can't deliver.
func TestFanoutForOnlyWhenAsked(t *testing.T) {
	ctx := context.Background()
	k := kafkaEnv{}
	fan, done, err := k.fanoutFor(ctx, false)
	if err != nil || fan != nil {
		t.Fatalf("deliver=false: fan %v err %v, want nil, nil", fan, err)
	}
	done()
	isolateEnv(t)
	fan, done, err = k.fanoutFor(ctx, true)
	if err != nil || fan == nil {
		t.Fatalf("deliver=true: fan %v err %v", fan, err)
	}
	done()
	t.Setenv("ZALO_PG", "postgres://zalo:zalo@127.0.0.1:1/zalo?connect_timeout=1")
	if _, _, err := k.fanoutFor(ctx, true); err == nil {
		t.Fatal("fanoutFor succeeded with Postgres down")
	}
}

// TestKafkaAdminCommands drives the operator workflow of README drills 1-7 end to end through
// runKafka: init creates the topics (twice, idempotent), status shows 16 partitions with their
// leader/ISR, both consumer groups and the outbox, poison parks a record for an empty conv,
// replay prints it, `dlq redrive` with an empty DLQ moves nothing, and `replay --deliver`
// really bumps a member's inbox (devices must see what Kafka still holds).
func TestKafkaAdminCommands(t *testing.T) {
	prefix, kargs, brokers := kafkaPrefixed(t)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	out := captureStdout(t)
	run := func(args ...string) string {
		t.Helper()
		before := len(out.String())
		if err := runKafka(ctx, append(args, kargs...)); err != nil {
			t.Fatalf("zalo kafka %v: %v", args, err)
		}
		return out.String()[before:]
	}
	tp := bus.Topics{Prefix: prefix}
	for range 2 {
		if got := run("init"); !strings.Contains(got, "topics ready: "+tp.Committed()+" "+tp.DLQ()) {
			t.Fatalf("init output = %q", got)
		}
	}
	if err := runMigrate(ctx); err != nil {
		t.Fatal(err)
	}

	got := run("status")
	for _, want := range []string{"brokers alive: [", tp.Committed() + " (leader / replicas / in-sync)", "p15 leader", "group " + tp.Name(bus.GroupDelivery), "group " + tp.Name(bus.GroupStats), "dlq records: 0", "outbox rows waiting: 0"} {
		if !strings.Contains(got, want) {
			t.Errorf("status lacks %q:\n%s", want, got)
		}
	}
	if n := strings.Count(got, "  p"); n < 16 {
		t.Errorf("status lists %d partitions, want 16:\n%s", n, got)
	}

	if got := run("poison"); !strings.Contains(got, "poison record for conv 17 written to "+tp.Committed()+" p1") {
		t.Fatalf("poison output = %q", got)
	}
	got = run("replay", "--conv", "17")
	if !strings.Contains(got, "conv 17 #1 mallory@drill: poison drill") || !strings.Contains(got, "1 record(s)") {
		t.Fatalf("replay output = %q", got)
	}
	if got := run("dlq", "redrive"); !strings.Contains(got, "redrove 0 record(s)") {
		t.Fatalf("redrive output = %q", got)
	}
	if got := run("replay", "--conv", "17", "--since", "1ns"); !strings.Contains(got, "0 record(s)") {
		t.Fatalf("replay --since filtered nothing: %q", got)
	}

	cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...), kgo.RecordPartitioner(kgo.ManualPartitioner()))
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close()
	rec, err := bus.Record(tp, proto.Message{ConvID: 1, Seq: 7, ServerMsgID: "s7", Sender: "alice", SenderDevice: "phone", Body: "replayed", TS: time.Now().UnixMilli()})
	if err != nil {
		t.Fatal(err)
	}
	if err := cl.ProduceSync(ctx, rec).FirstErr(); err != nil {
		t.Fatal(err)
	}
	if got := run("replay", "--conv", "1", "--deliver"); !strings.Contains(got, "conv 1 #7 alice@phone: replayed") {
		t.Fatalf("replay --deliver output = %q", got)
	}
	items, err := inbox.New(redisClient()).List(ctx, "bob", 10)
	if err != nil || len(items) != 1 || items[0].ConvID != 1 || items[0].LastSeq != 7 {
		t.Fatalf("bob's inbox = %+v, %v; replay --deliver must bump it", items, err)
	}
}

// TestKafkaRedriveMovesDLQBack: records parked in the DLQ (drill 7's end state) go back onto
// msg.committed with `dlq redrive`, which says how many it moved.
func TestKafkaRedriveMovesDLQBack(t *testing.T) {
	prefix, kargs, brokers := kafkaPrefixed(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	out := captureStdout(t)
	if err := runKafka(ctx, append([]string{"init"}, kargs...)); err != nil {
		t.Fatal(err)
	}
	tp := bus.Topics{Prefix: prefix}
	cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...), kgo.RecordPartitioner(kgo.ManualPartitioner()))
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close()
	rec, _ := bus.Record(tp, proto.Message{ConvID: 17, Seq: 1, ServerMsgID: "dlq1", Sender: "mallory", SenderDevice: "drill", Body: "parked", TS: 1})
	rec.Topic = tp.DLQ()
	rec.Partition = 0
	if err := cl.ProduceSync(ctx, rec).FirstErr(); err != nil {
		t.Fatal(err)
	}
	if err := runKafka(ctx, append([]string{"dlq", "redrive"}, kargs...)); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "redrove 1 record(s)") {
		t.Fatalf("output = %q", out.String())
	}
	if err := runKafka(ctx, append([]string{"replay", "--conv", "17"}, kargs...)); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "17 #1 mallory@drill: parked") {
		t.Fatalf("redriven record is not on msg.committed: %q", out.String())
	}
}

// TestRunStatsCountsCommittedRecords: `zalo stats` announces which topic it counts, prints a
// line for each conversation whose counters changed (exactly-once, from the committed topic),
// and returns nil when its context ends.
func TestRunStatsCountsCommittedRecords(t *testing.T) {
	_, kargs, _ := kafkaPrefixed(t)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	out := captureStdout(t)
	for _, a := range [][]string{{"init"}, {"poison"}} {
		if err := runKafka(ctx, append(a, kargs...)); err != nil {
			t.Fatal(err)
		}
	}
	stop := startRole(t, "runStats", func(c context.Context) error {
		return runStats(c, append([]string{"--instance", "cmdtest"}, kargs...))
	})
	testenv.Eventually(t, 60*time.Second, "stats to print conv 17's counters", func() bool {
		return strings.Contains(out.String(), "conv 17: 1 messages, 0 recalls, last seq 1")
	})
	if !strings.Contains(out.String(), "zalo stats: counting ") {
		t.Errorf("no banner in %q", out.String())
	}
	stop()
}

// TestRunKafkaRejectsFlagsAfterPositional: Go's flag package stops at the first non-flag, so
// `zalo kafka poison 17 --topic-prefix test.1.` used to drop --topic-prefix without a word and
// write the poison record to the DEFAULT topic (the demo's msg.committed). Trailing arguments
// must be an error that says to put flags first. The brokers here are a closed port, so a
// regression cannot write anywhere real.
func TestRunKafkaRejectsFlagsAfterPositional(t *testing.T) {
	t.Setenv("ZALO_KAFKA", "127.0.0.1:1")
	t.Setenv("ZALO_PG", testenv.PGURL(t))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, args := range [][]string{
		{"poison", "17", "--topic-prefix", "test.1."},
		{"status", "extra"},
		{"replay", "--conv", "1", "stray"},
	} {
		err := runKafka(ctx, args)
		if err == nil || !strings.Contains(err.Error(), "flags must come before") {
			t.Errorf("zalo kafka %v: err = %v, want the flags-first error", args, err)
		}
	}
}
