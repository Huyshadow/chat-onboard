//go:build e2e

package e2e

import (
	"context"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kgo"
)

// Every test here is one of README's nine Kafka drills (plus the basic flow), in --bus kafka,
// against real cores, CSes, the stats counter and the three Docker brokers. Drills that kill
// brokers restore all three before they end.

// restoreBrokers starts any stopped broker and waits until all three are healthy AND following
// the metadata quorum. "Healthy" is not enough: after drill 3 (two of three voters killed),
// Kafka 4.1's lone survivor sometimes never fetches the metadata log again once the others are
// back (LogEndOffset -1 in `kafka-metadata-quorum describe --replication`). It keeps answering
// clients with stale metadata, so every topic created afterwards is UNKNOWN_TOPIC_OR_PARTITION
// through it. A restart fixes it; this does that for any voter still not caught up after 20s.
func restoreBrokers(t *testing.T) {
	t.Helper()
	compose(t, "up", "-d", "--wait", "kafka-1", "kafka-2", "kafka-3")
	stuckSince := map[string]time.Time{}
	eventually(t, 3*time.Minute, "every voter following the metadata quorum", func() bool {
		lagging := quorumLagging()
		if lagging == nil {
			return false // the describe itself failed; try again
		}
		for _, b := range lagging {
			if stuckSince[b].IsZero() {
				stuckSince[b] = time.Now()
			} else if time.Since(stuckSince[b]) > 20*time.Second {
				t.Logf("%s is not following the metadata quorum; restarting it", b)
				compose(t, "restart", b)
				compose(t, "up", "-d", "--wait", b)
				delete(stuckSince, b)
			}
		}
		return len(lagging) == 0
	})
}

// quorumLagging lists the brokers ("kafka-N") whose metadata log is missing or far behind the
// leader's, or nil if the quorum can't be described right now.
func quorumLagging() []string {
	for _, via := range []string{"kafka-2", "kafka-3", "kafka-1"} {
		cmd := exec.Command("docker", "compose", "exec", "-T", via, "/opt/kafka/bin/kafka-metadata-quorum.sh",
			"--bootstrap-server", "localhost:9092", "describe", "--replication")
		cmd.Dir = root
		out, err := cmd.Output()
		if err != nil {
			continue
		}
		lagging := []string{}
		for _, line := range strings.Split(string(out), "\n")[1:] {
			f := strings.Fields(line)
			if len(f) < 4 {
				continue
			}
			end, _ := strconv.ParseInt(f[2], 10, 64)
			lag, _ := strconv.ParseInt(f[3], 10, 64)
			if end < 0 || lag > 1000 {
				lagging = append(lagging, "kafka-"+f[0])
			}
		}
		return lagging
	}
	return nil
}

// statusOut runs `zalo kafka status` and returns its output even if it fails (quorum loss).
func (c *cluster) statusOut() string {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "kafka", "status", "--topic-prefix", c.topics.Prefix)
	cmd.Env = env(c.home)
	out, _ := cmd.CombinedOutput()
	return string(out)
}

// TestKafkaSendDeliverCount: the basic kafka-mode flow. A message goes outbox → pump →
// msg.committed → zalo-delivery → bob, and the exactly-once counter counts it.
func TestKafkaSendDeliverCount(t *testing.T) {
	c := newCluster(t, "kafka")
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"})
	bob := c.cli("bob", "pc", []string{"cs-2", "cs-1"})
	seq := alice.sendOK(1, "hello via kafka")
	bob.expect(fmt.Sprintf(`\[conv 1 #%d\] alice@phone: hello via kafka`, seq), 60*time.Second)
	eventually(t, 30*time.Second, "the counter line", func() bool {
		return strings.Contains(c.nodes["stats"].log(), "conv 1: 1 messages, 0 recalls")
	})
}

// TestDrill1BrokerDown: one of three brokers dies. Every partition's ISR shrinks to 2 and sends
// keep working (replication factor 3, min.insync.replicas 2).
func TestDrill1BrokerDown(t *testing.T) {
	c := newCluster(t, "kafka")
	c.up()
	defer restoreBrokers(t)
	alice := c.cli("alice", "phone", []string{"cs-1"})
	bob := c.cli("bob", "pc", []string{"cs-2", "cs-1"})
	compose(t, "kill", "kafka-2")
	eventually(t, 60*time.Second, "brokers alive [1 3]", func() bool {
		return strings.Contains(c.statusOut(), "brokers alive: [1 3]")
	})
	for i := 1; i <= 3; i++ {
		alice.sendOK(1, fmt.Sprintf("one-broker-down-%d", i))
	}
	for i := 1; i <= 3; i++ {
		bob.expect(fmt.Sprintf(`alice@phone: one-broker-down-%d`, i), 90*time.Second)
	}
}

// produceISR3 writes one record to the drill.isr3 topic (min.insync.replicas 3) with acks=all
// through the console producer inside kafka-1, and returns its output.
func (c *cluster) produceISR3(t *testing.T) (string, error) {
	t.Helper()
	cmd := exec.Command("sh", "-c", fmt.Sprintf(`(echo x; sleep 8) | docker compose exec -T kafka-1 /opt/kafka/bin/kafka-console-producer.sh `+
		`--bootstrap-server localhost:9092 --topic %s --producer-property acks=all --producer-property delivery.timeout.ms=6000 `+
		`--producer-property request.timeout.ms=3000`, c.topics.DrillISR3()))
	cmd.Dir = root
	out, err := cmd.CombinedOutput()
	return string(out), err
}

// TestDrill2MinISRRefusesWrites: with one broker dead, a topic that demands 3 in-sync replicas
// refuses an acks=all write at once (NOT_ENOUGH_REPLICAS); with the broker back it accepts.
func TestDrill2MinISRRefusesWrites(t *testing.T) {
	c := newCluster(t, "kafka")
	defer restoreBrokers(t)
	compose(t, "kill", "kafka-2")
	eventually(t, 60*time.Second, "brokers alive [1 3]", func() bool {
		return strings.Contains(c.statusOut(), "brokers alive: [1 3]")
	})
	// If the dead broker led drill.isr3, the first attempts time out while leadership moves;
	// the refusal this drill is about comes from the new leader, so try until it shows.
	var out string
	eventually(t, 90*time.Second, "NOT_ENOUGH_REPLICAS from the leader", func() bool {
		out, _ = c.produceISR3(t)
		return strings.Contains(out, "NOT_ENOUGH_REPLICAS") || strings.Contains(out, "NotEnoughReplicas")
	})
	restoreBrokers(t)
	eventually(t, 120*time.Second, "the write accepted with all three brokers", func() bool {
		out, _ := c.produceISR3(t)
		return !strings.Contains(out, "ERROR") && !strings.Contains(out, "Exception")
	})
}

// TestDrill3QuorumLoss: two brokers die. Sends are still ACKed (committed in Postgres) but
// nothing is delivered; the outbox holds them. When the brokers return, bob gets all five, in
// order: the outbox decouples "committed" from "published".
func TestDrill3QuorumLoss(t *testing.T) {
	c := newCluster(t, "kafka")
	c.up()
	defer restoreBrokers(t)
	alice := c.cli("alice", "phone", []string{"cs-1"})
	bob := c.cli("bob", "pc", []string{"cs-2", "cs-1"})
	compose(t, "kill", "kafka-2", "kafka-3")
	for i := 1; i <= 5; i++ {
		alice.sendOK(1, fmt.Sprintf("quorum-lost-%d", i))
	}
	bob.never(`quorum-lost`, 3*time.Second)
	eventually(t, 30*time.Second, "5 outbox rows waiting", func() bool {
		return len(queryInts(t, `SELECT seq FROM outbox`)) == 5
	})
	restoreBrokers(t)
	for i := 1; i <= 5; i++ {
		bob.expect(fmt.Sprintf(`alice@phone: quorum-lost-%d$`, i), 180*time.Second)
	}
}

// TestDrill4CrashAfterPublish: the owner exits between its Kafka commit and the outbox DELETE
// (the dual-write gap). The next owner republishes the row, so the same seq sits twice in
// msg.committed, yet bob shows it once and the counter adds one.
func TestDrill4CrashAfterPublish(t *testing.T) {
	c := newCluster(t, "kafka")
	sql(t, `INSERT INTO conv_members VALUES (9, 'alice'), (9, 'bob')`)
	c.up()
	// Rebalancing hands a newcomer the HIGHEST partitions, so a core restarted next to one that
	// holds all 16 is sure to own partition 9.
	c.nodes["core-1"].kill()
	c.waitBalanced(1)
	c.start("core-1", "--chaos-crash-after-publish")
	c.waitBalanced(2)
	if n, _ := ownerNode(t, 9); n != "core-1" {
		t.Fatalf("partition 9 is on %s, want the chaos core", n)
	}
	alice := c.cli("alice", "phone", []string{"cs-2"})
	bob := c.cli("bob", "pc", []string{"cs-2"})
	seq := alice.sendOK(9, "dual-write-gap")
	eventually(t, 30*time.Second, "the chaos core to exit after publishing", func() bool {
		return !c.nodes["core-1"].alive() && strings.Contains(c.nodes["core-1"].log(), "chaos: exiting after a Kafka commit")
	})
	bob.expect(fmt.Sprintf(`\[conv 9 #%d\] alice@phone: dual-write-gap`, seq), 120*time.Second)
	bob.never(`dual-write-gap`, 5*time.Second)
	eventually(t, 60*time.Second, "the counter to count it once", func() bool {
		return strings.Contains(c.nodes["stats"].log(), "conv 9: 1 messages")
	})
}

// TestDrill5FreezeFencesProducer: the owner of partition 1 freezes mid-burst (a GC pause) for
// longer than its lease. A new owner takes over and fences the old producer; when the frozen core
// wakes, it cannot commit. 200 messages, no gap, no duplicate, all delivered once.
func TestDrill5FreezeFencesProducer(t *testing.T) {
	c := newCluster(t, "kafka")
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1", "cs-2"})
	bob := c.cli("bob", "pc", []string{"cs-2", "cs-1"})
	alice.do("burst 1 200")
	alice.expect(`✓ sent  conv 1`, 30*time.Second)
	victim, _ := ownerNode(t, 1)
	c.nodes[victim].signal(syscallSTOP)
	time.Sleep(6 * time.Second)
	c.nodes[victim].signal(syscallCONT)
	alice.expect(`⏱ burst of 200 in conv 1`, 180*time.Second)
	dense(t, "seq of conv 1", queryInts(t, `SELECT seq FROM messages WHERE conv_id = 1 ORDER BY seq`))
	bob.expect(`\[conv 1 #200\]`, 180*time.Second)
	if n := bob.count(`\[conv 1 #`); n != 200 {
		t.Fatalf("bob showed %d messages of conv 1, want exactly 200", n)
	}
}

// TestDrill6ConsumerFailover: a core crashes. Its zalo-delivery partitions stay assigned to it
// until the session timeout (~45s), then move; messages in them arrive late but arrive.
func TestDrill6ConsumerFailover(t *testing.T) {
	c := newCluster(t, "kafka")
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"})
	bob := c.cli("bob", "pc", []string{"cs-1"})
	c.nodes["core-2"].kill()
	start := time.Now()
	alice.sendOK(1, "failover-1")
	alice.sendOK(2, "failover-2")
	// Conv 1 and conv 2 ride different Kafka partitions, and the crashed core held some of them
	// until the session timeout: either message may arrive first, so neither waits behind the
	// other (found when failover-2 came first and an in-order expect never saw it).
	bob.expectAll(120*time.Second, `alice@phone: failover-1`, `alice@phone: failover-2`)
	t.Logf("both delivered %s after the crash", time.Since(start).Round(time.Second))
}

// TestDrill7PoisonToDLQAndRedrive: a record for a conversation with no members can never be
// delivered: it is parked in the DLQ and conv 1 (same partition) keeps flowing. Once conv 17
// has a member, redrive moves it back and it is delivered; a second redrive finds nothing.
func TestDrill7PoisonToDLQAndRedrive(t *testing.T) {
	c := newCluster(t, "kafka")
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"})
	bob := c.cli("bob", "pc", []string{"cs-2"})
	if out := c.run(60*time.Second, "kafka", "poison", "--topic-prefix", c.topics.Prefix); !strings.Contains(out, "poison record for conv 17") {
		t.Fatalf("poison: %s", out)
	}
	alice.sendOK(1, "after-poison")
	bob.expect(`alice@phone: after-poison`, 60*time.Second)
	eventually(t, 60*time.Second, "dlq records: 1", func() bool { return strings.Contains(c.statusOut(), "dlq records: 1") })
	if !strings.Contains(c.nodes["core-1"].log()+c.nodes["core-2"].log(), "poison record parked") {
		t.Fatal("no core logged the poison record")
	}
	sql(t, `INSERT INTO conv_members VALUES (17, 'bob')`)
	if out := c.run(60*time.Second, "kafka", "dlq", "redrive", "--topic-prefix", c.topics.Prefix); !strings.Contains(out, "redrove 1 record(s)") {
		t.Fatalf("first redrive: %s", out)
	}
	bob.expect(`\[conv 17 #1\] mallory@drill: poison drill`, 60*time.Second)
	if out := c.run(60*time.Second, "kafka", "dlq", "redrive", "--topic-prefix", c.topics.Prefix); !strings.Contains(out, "redrove 0 record(s)") {
		t.Fatalf("second redrive: %s", out)
	}
}

// countRecords reads partition p of topic from start to end and returns how many records it has.
func countRecords(t *testing.T, topic string, p int32) int {
	t.Helper()
	cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...),
		kgo.ConsumePartitions(map[string]map[int32]kgo.Offset{topic: {p: kgo.NewOffset().AtStart()}}),
		kgo.FetchIsolationLevel(kgo.ReadCommitted()))
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close()
	adm := kadm.NewClient(cl)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	ends, err := adm.ListEndOffsets(ctx, topic)
	if err != nil {
		t.Fatal(err)
	}
	end, _ := ends.Lookup(topic, p)
	n := 0
	for {
		fs := cl.PollFetches(ctx)
		if ctx.Err() != nil {
			return n
		}
		done := false
		fs.EachRecord(func(r *kgo.Record) {
			n++
			if r.Offset >= end.Offset-2 { // the last offsets may be transaction markers
				done = true
			}
		})
		if done {
			return n
		}
	}
}

// TestDrill8Compaction: conv.stats keeps only the newest value per conversation, but only in
// closed segments. 600 updates for conv 1 shrink to a handful after the segment rolls (60s) and
// the cleaner runs; offsets are not renumbered.
func TestDrill8Compaction(t *testing.T) {
	if testing.Short() {
		t.Skip("drill 8 waits for a segment roll and the log cleaner (~2-3 min)")
	}
	c := newCluster(t, "kafka")
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"})
	for range 3 {
		alice.do("burst 1 200")
		alice.expect(`⏱ burst of 200 in conv 1`, 120*time.Second)
	}
	eventually(t, 60*time.Second, "the counter at 600", func() bool {
		return strings.Contains(c.nodes["stats"].log(), "conv 1: 600 messages")
	})
	before := countRecords(t, c.topics.Stats(), 1)
	t.Logf("conv.stats p1 holds %d records before compaction", before)
	time.Sleep(65 * time.Second) // let the active segment age past segment.ms
	alice.sendOK(1, "roll the segment")
	eventually(t, 180*time.Second, "conv.stats p1 compacted", func() bool {
		return countRecords(t, c.topics.Stats(), 1) < before/10
	})
}

// TestDrill9CounterSurvivesReplay: the counter's input offsets are rewound to the start. It
// restores its totals from conv.stats and skips everything it already counted (seq <= last_seq),
// so a full replay adds nothing; the next real message adds exactly one.
func TestDrill9CounterSurvivesReplay(t *testing.T) {
	c := newCluster(t, "kafka")
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"})
	for i := 1; i <= 3; i++ {
		alice.sendOK(1, fmt.Sprintf("count-%d", i))
	}
	eventually(t, 60*time.Second, "the counter at 3", func() bool {
		return strings.Contains(c.nodes["stats"].log(), "conv 1: 3 messages")
	})
	c.nodes["stats"].stop(15 * time.Second)
	compose(t, "exec", "-T", "kafka-1", "/opt/kafka/bin/kafka-consumer-groups.sh", "--bootstrap-server", "localhost:9092",
		"--group", c.topics.Name("zalo-stats"), "--reset-offsets", "--to-earliest", "--topic", c.topics.Committed(), "--execute")
	p := c.start("stats")
	time.Sleep(8 * time.Second)
	if n := strings.Count(p.log(), "conv 1:"); n != 0 {
		t.Fatalf("the replay printed %d counter lines, want none:\n%s", n, p.log())
	}
	alice.sendOK(1, "count-4")
	eventually(t, 60*time.Second, "the counter at 4", func() bool {
		return strings.Contains(p.log(), "conv 1: 4 messages")
	})
}
