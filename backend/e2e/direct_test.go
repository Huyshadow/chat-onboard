//go:build e2e

package e2e

import (
	"context"
	"crypto/rand"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Every test here is one README demo (or a ZL-M6 addition), run against real processes. The
// test name says which.

// TestDemo1IdempotentResend: alice sends, then resends the SAME client_msg_id. Both ACKs carry
// the same seq, and bob shows the message once.
func TestDemo1IdempotentResend(t *testing.T) {
	c := newCluster(t)
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"})
	bob := c.cli("bob", "pc", []string{"cs-2", "cs-1"})
	seq := alice.sendOK(1, "hi")
	alice.do("resend")
	alice.expect(fmt.Sprintf(`✓ sent  conv 1 #%d$`, seq), 10*time.Second)
	bob.expect(fmt.Sprintf(`\[conv 1 #%d\] alice@phone: hi$`, seq), 10*time.Second)
	bob.never(`alice@phone: hi$`, time.Second)
	if n := len(queryInts(t, `SELECT server_id FROM messages WHERE conv_id = 1`)); n != 1 {
		t.Fatalf("%d rows for one message sent twice", n)
	}
}

// TestDirectCleanupSurvivesOwnerRestart exercises edge ⑦ cleanup after a pipelined burst.
// Deleting completed outbox rows must preserve the message log's dedupe across a core restart.
func TestDirectCleanupSurvivesOwnerRestart(t *testing.T) {
	c := newCluster(t)
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"}, "--batch", "12")
	bob := c.cli("bob", "pc", []string{"cs-2"})
	const total = 140
	alice.do("burst 1 %d", total)
	alice.expect(`⏱ burst of 140 in conv 1: all ACKed`, 60*time.Second)
	eventually(t, 15*time.Second, "bob to receive every burst message", func() bool {
		return bob.count(`\[conv 1 #\d+\] alice@phone:`) == total
	})
	eventually(t, 5*time.Second, "completed direct outbox to drain while cores stay up", func() bool {
		return queryInts(t, `SELECT count(*) FROM outbox WHERE conv_id = 1`)[0] == 0
	})
	seqs := queryInts(t, `SELECT server_id FROM messages WHERE conv_id = 1 ORDER BY server_id`)
	if len(seqs) != total {
		t.Fatalf("burst committed %d messages, want %d", len(seqs), total)
	}
	dense(t, "direct burst", seqs)
	victim, _ := ownerNode(t, 1)
	c.nodes[victim].stop(10 * time.Second)
	c.waitBalanced(1)
	c.start(victim)
	c.waitBalanced(2)
	alice.do("resend")
	alice.expect(`✓ sent  conv 1 #140$`, 30*time.Second)
	if got := queryInts(t, `SELECT server_id FROM messages WHERE conv_id = 1 ORDER BY server_id`); len(got) != total {
		t.Fatalf("resend after cleanup and restart committed %d messages, want %d", len(got), total)
	}
	bob.never(`\[conv 1 #141\]`, time.Second)
}

// TestDemo2CSFailover: bob's CS dies. He reconnects to the other one, and the 3 messages sent
// meanwhile arrive through INBOX → SYNC: the registry is a hint, the Log is the truth.
func TestDemo2CSFailover(t *testing.T) {
	c := newCluster(t)
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"})
	bob := c.cli("bob", "pc", []string{"cs-2", "cs-1"})
	c.nodes["cs-2"].kill()
	for i := 1; i <= 3; i++ {
		alice.sendOK(1, fmt.Sprintf("while-away-%d", i))
	}
	bob.expect(`· disconnected from 127.0.0.1:17002`, 10*time.Second)
	bob.expect(`· connected to e2e-cs-1`, 30*time.Second)
	for i := 1; i <= 3; i++ {
		bob.expect(fmt.Sprintf(`alice@phone: while-away-%d$`, i), 15*time.Second)
	}
}

// TestDemo3CoreFailover: the owner of partition 2 is killed. A send in conv 2 gets "retry",
// is retried automatically and commits; the survivor holds partition 2 with a higher epoch.
func TestDemo3CoreFailover(t *testing.T) {
	c := newCluster(t)
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"})
	alice.sendOK(2, "before")
	victim, epoch := ownerNode(t, 2)
	c.nodes[victim].kill()
	alice.sendOK(2, "after-kill")
	eventually(t, 15*time.Second, "partition 2 to move", func() bool {
		n, e := ownerNode(t, 2)
		return n != "" && n != victim && e > epoch
	})
}

// TestGracefulStopHandsOverAtOnce (demo 3, `stop` variant + ZL-M6): SIGTERM releases the
// leases and leaves the directory, so the survivor owns all 16 partitions well inside the 3s
// TTL a crash would cost.
func TestGracefulStopHandsOverAtOnce(t *testing.T) {
	c := newCluster(t)
	c.up()
	start := time.Now()
	c.nodes["core-1"].stop(10 * time.Second)
	c.waitBalanced(1)
	if d := time.Since(start); d > 2500*time.Millisecond {
		t.Fatalf("hand-over after a graceful stop took %s, want < 2.5s (no TTL wait)", d)
	}
}

// TestDemo4QuitMidFailover: alice queues A and B while conv 2's owner is dead and quits at
// once. Started again, her saved outbox sends both, and they commit as A then B.
func TestDemo4QuitMidFailover(t *testing.T) {
	c := newCluster(t)
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"})
	victim, _ := ownerNode(t, 2)
	c.nodes[victim].kill()
	alice.do("send 2 A")
	alice.do("send 2 B")
	alice.quit()
	alice2 := c.cli("alice", "phone", []string{"cs-1"})
	alice2.expect(`sending 1 pending conversation queue`, 10*time.Second)
	eventually(t, 30*time.Second, "A and B committed", func() bool {
		return len(queryStrings(t, `SELECT body FROM messages WHERE conv_id = 2`)) == 2
	})
	if got := strings.Join(queryStrings(t, `SELECT body FROM messages WHERE conv_id = 2 ORDER BY server_id`), ","); got != "A,B" {
		t.Fatalf("conv 2 = %s, want A,B", got)
	}
}

// TestDemo5SweeperDeliversAfterSkippedFanout: both cores ACK but never fan out (chaos). bob
// still gets the message, about 0.5s later, from the outbox sweeper woken by NOTIFY.
func TestDemo5SweeperDeliversAfterSkippedFanout(t *testing.T) {
	c := newCluster(t)
	c.start("core-1", "--chaos-skip-fanout")
	c.start("core-2", "--chaos-skip-fanout")
	c.start("cs-1")
	c.start("cs-2")
	c.waitBalanced(2)
	alice := c.cli("alice", "phone", []string{"cs-1"})
	bob := c.cli("bob", "pc", []string{"cs-2"})
	start := time.Now()
	seq := alice.sendOK(1, "via-sweeper")
	bob.expect(fmt.Sprintf(`\[conv 1 #%d\] alice@phone: via-sweeper`, seq), 10*time.Second)
	t.Logf("delivered by the sweeper %s after the send", time.Since(start).Round(10*time.Millisecond))
	eventually(t, 5*time.Second, "a sweeper log line", func() bool {
		return strings.Contains(c.nodes["core-1"].log()+c.nodes["core-2"].log(), "outbox sweeper delivered")
	})
}

// TestDemo6Pipelining (v6: batching): with 60ms of lag, batches of 12 beat batches of 1 by a wide
// margin, and each device's messages commit in typing order, once each, even when the owner is
// killed mid-burst (one SEND_BATCH in flight per conversation; there is no dev_seq any more).
func TestDemo6Pipelining(t *testing.T) {
	c := newCluster(t)
	c.up()
	burst := func(device, batch string, n int) time.Duration {
		z := c.cli("alice", device, []string{"cs-1"}, "--lag", "60ms", "--batch", batch)
		z.do("burst 1 %d", n)
		m := z.expect(fmt.Sprintf(`⏱ burst of %d in conv 1: all ACKed in (\S+)`, n), 90*time.Second)
		d, _ := time.ParseDuration(m[1])
		return d
	}
	slow, fast := burst("w1", "1", 20), burst("w8", "12", 20)
	t.Logf("burst of 20: batch 1 %s, batch 12 %s", slow, fast)
	if fast*2 > slow {
		t.Fatalf("batches of 12 (%s) are not clearly faster than batches of 1 (%s)", fast, slow)
	}

	z := c.cli("alice", "kill-mid", []string{"cs-1"}, "--lag", "20ms", "--batch", "12")
	z.do("burst 1 60")
	z.expect(`✓ sent  conv 1`, 20*time.Second)
	victim, _ := ownerNode(t, 1)
	c.nodes[victim].kill()
	z.expect(`⏱ burst of 60 in conv 1`, 90*time.Second)
	for _, dev := range []string{"w1", "w8", "kill-mid"} {
		inBurstOrder(t, "alice@"+dev, queryStrings(t,
			`SELECT body FROM messages WHERE sender_device = $1 ORDER BY server_id`, dev))
	}
}

// TestDemo7Files: a file goes over HTTP in chunks and the message only references it. bob gets
// the reference, can fetch a byte range (206) from either core, carol (not a member) gets 404,
// and sending the same file again re-uses the same upload.
func TestDemo7Files(t *testing.T) {
	c := newCluster(t)
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"})
	bob := c.cli("bob", "pc", []string{"cs-2"})
	path := filepath.Join(t.TempDir(), "clip.bin")
	data := make([]byte, 1_300_000)
	rand.Read(data)
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
	alice.do("file 1 %s look", path)
	m := bob.expect(`alice@phone: look 📎 clip.bin \((\d+) bytes, ([^)]+)\) media_id=(\S+)`, 30*time.Second)
	if m[1] != strconv.Itoa(len(data)) {
		t.Fatalf("attachment size %s, want %d", m[1], len(data))
	}
	id := m[3]
	for _, core := range []int{1, 2} {
		code, body := httpGet(fmt.Sprintf("%s/media/%s", coreURL(core), id),
			map[string]string{"X-Chat-User": "bob", "X-Chat-Device": "pc", "Range": "bytes=0-99"})
		if code != http.StatusPartialContent || body != string(data[:100]) {
			t.Fatalf("core-%d range GET: %d (%d bytes), want 206 with the first 100 bytes", core, code, len(body))
		}
	}
	if code, _ := httpGet(fmt.Sprintf("%s/media/%s", coreURL(1), id), map[string]string{"X-Chat-User": "carol", "X-Chat-Device": "pc"}); code != http.StatusNotFound {
		t.Fatalf("carol GET = %d, want 404", code)
	}
	alice.do("file 1 %s again", path)
	again := bob.expect(`alice@phone: again 📎 clip.bin .* media_id=(\S+)`, 30*time.Second)
	if again[1] != id {
		t.Fatalf("second send of the same file got media_id %s, want the same upload %s", again[1], id)
	}
}

// TestDemo8Recall: bob sees the recall event; a brand-new device syncing afterwards sees only
// "(message recalled)", never the text.
func TestDemo8Recall(t *testing.T) {
	c := newCluster(t)
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"})
	bob := c.cli("bob", "pc", []string{"cs-2"})
	seq := alice.sendOK(1, "oops")
	bob.expect(`alice@phone: oops$`, 10*time.Second)
	alice.do("recall 1 %d", seq)
	alice.expect(`✓ sent  conv 1`, 10*time.Second)
	bob.expect(fmt.Sprintf(`alice@phone: ↩ recalled #%d`, seq), 10*time.Second)
	tablet := c.cli("bob", "tablet", []string{"cs-1"})
	tablet.do("sync 1")
	tablet.expect(fmt.Sprintf(`\[conv 1 #%d\] alice@phone: \(message recalled\)`, seq), 10*time.Second)
	if tablet.count(`oops`) != 0 {
		t.Fatal("the recalled text reached a device that synced after the recall")
	}
}

// TestDemo9Receipts: alice learns bob and carol have her message, then that bob read it. carol,
// who sent nothing, gets no receipts at all.
func TestDemo9Receipts(t *testing.T) {
	c := newCluster(t)
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"})
	bob := c.cli("bob", "pc", []string{"cs-2"})
	carol := c.cli("carol", "pc", []string{"cs-1"})
	seq := alice.sendOK(2, "hi all")
	bob.expect(`alice@phone: hi all`, 10*time.Second)
	carol.expect(`alice@phone: hi all`, 10*time.Second)
	alice.expect(fmt.Sprintf(`✓✓ conv 2: (bob|carol) has #%d, read #0`, seq), 10*time.Second)
	alice.expect(fmt.Sprintf(`✓✓ conv 2: (bob|carol) has #%d, read #0`, seq), 10*time.Second)
	bob.do("read 2")
	alice.expect(fmt.Sprintf(`✓✓ conv 2: bob has #%d, read #%d`, seq, seq), 10*time.Second)
	carol.never(`✓✓`, time.Second)
}

// TestDemo10FairShare (ZL-M6): a restarted core gets its share back (8/8), a third core takes
// one (6/5/5), and a crashed core's partitions return to the survivors after the TTL.
func TestDemo10FairShare(t *testing.T) {
	c := newCluster(t)
	c.up()
	c.nodes["core-1"].kill()
	c.waitBalanced(1)
	c.start("core-1")
	c.waitBalanced(2)
	c.start("core-3")
	c.waitBalanced(3)
	c.nodes["core-3"].kill()
	c.waitBalanced(2)
	alice := c.cli("alice", "phone", []string{"cs-1"})
	alice.sendOK(1, "still-works")
}

// TestDemo11CircuitBreaker (ZL-M6): with core-2 frozen (accepts, never answers), a burst from
// cs-1 still completes: the breakers stop sending to it after 3 timeouts, its lease expires, and
// core-1 takes its partitions. cs-1 counts the skipped calls.
func TestDemo11CircuitBreaker(t *testing.T) {
	c := newCluster(t)
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"})
	c.nodes["core-2"].signal(syscallSTOP)
	defer c.nodes["core-2"].signal(syscallCONT)
	alice.do("burst 1 10")
	alice.expect(`⏱ burst of 10 in conv 1`, 60*time.Second)
	alice.do("burst 2 10")
	alice.expect(`⏱ burst of 10 in conv 2`, 60*time.Second)
	if n := vars(t, adminURL(1), "breaker_open"); n == 0 {
		t.Fatal("cs-1 never skipped the frozen core: breaker_open is 0")
	}
	c.nodes["core-2"].signal(syscallCONT)
	alice.sendOK(1, "after-thaw")
}

// TestDemo12MembershipCache (ZL-M6): carol is refused in conv 1, is added with plain SQL, and is
// served at once (the trigger's NOTIFY invalidated every core's cache); removed again, she stops
// receiving.
func TestDemo12MembershipCache(t *testing.T) {
	c := newCluster(t)
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"})
	carol := c.cli("carol", "pc", []string{"cs-2"})
	carol.do("sync 1")
	carol.expect(`! error forbidden`, 10*time.Second)
	sql(t, `INSERT INTO conv_members VALUES (1, 'carol')`)
	time.Sleep(300 * time.Millisecond)
	alice.sendOK(1, "welcome-carol")
	carol.expect(`alice@phone: welcome-carol`, 10*time.Second)
	sql(t, `DELETE FROM conv_members WHERE conv_id = 1 AND user_id = 'carol'`)
	time.Sleep(300 * time.Millisecond)
	alice.sendOK(1, "carol-gone")
	carol.never(`carol-gone`, 2*time.Second)
}

// TestDemo13RateLimit (ZL-M6, v6): a burst of 30 runs into the per-device limit (5 at once, then
// 5/s, counted in messages); the whole batch is answered rate_limited and resent; every message
// still commits once, in order.
//
// cs-1 runs with 5/s, burst 5, not the default 20/s, burst 40. The CS takes a device's SENDs one at a
// time, core call included, so a device can only outrun the limit if the cores answer faster than
// 1/rate: at the default that is 50ms per send, and on a busy laptop (54ms per send) a burst of 100
// finished without ever being limited.
func TestDemo13RateLimit(t *testing.T) {
	c := newCluster(t)
	c.start("core-1")
	c.start("core-2")
	c.start("cs-1", "--send-rate", "5", "--send-burst", "5")
	c.start("cs-2")
	c.waitBalanced(2)
	alice := c.cli("alice", "phone", []string{"cs-1"})
	alice.do("burst 1 30")
	alice.expect(`⏱ burst of 30 in conv 1`, 60*time.Second)
	if alice.count(`rate limited; resending`) == 0 || vars(t, adminURL(1), "rate_limited") == 0 {
		t.Fatal("the burst was never rate limited")
	}
	inBurstOrder(t, "conv 1", queryStrings(t, `SELECT body FROM messages WHERE conv_id = 1 ORDER BY server_id`))
}

// TestQuoteHeavySync (ZL-M6, audit S1): 200 messages of 4000 '"' used to make one SYNC page of
// ~1.6 MB, over the frame cap, and lock every catching-up member out of the conversation. A new
// device now syncs all 200 over several pages without ever being disconnected.
func TestQuoteHeavySync(t *testing.T) {
	c := newCluster(t)
	c.up()
	// A raw INSERT skips Append's registration, and messages has a foreign key to devices.
	sql(t, `INSERT INTO users (user_id, display_name) VALUES ('alice', 'alice') ON CONFLICT DO NOTHING`)
	sql(t, `INSERT INTO devices (user_id, device_id) VALUES ('alice', 'phone') ON CONFLICT DO NOTHING`)
	sql(t, `INSERT INTO messages (conv_id, server_id, server_msg_id, sender_user, sender_device, client_msg_id, body, epoch)
	        SELECT 1, g, gen_random_uuid(), 'alice', 'phone', 'q-' || g, repeat('"', 4000), 0 FROM generate_series(1, 200) g`)
	ctx := context.Background()
	rdb.ZAdd(ctx, "inbox:{bob}", redisZ(time.Now().UnixMilli(), "1"))
	rdb.HSet(ctx, "inbox_last:{bob}", "1", 200)
	bob := c.cli("bob", "pc", []string{"cs-1"})
	bob.expect(`\[conv 1 #200\] alice@phone: "`, 30*time.Second)
	if bob.count(`disconnected`) != 0 {
		t.Fatal("bob was disconnected while syncing quote-heavy pages")
	}
	if n := vars(t, coreURL(1), "sync_pages_cut") + vars(t, coreURL(2), "sync_pages_cut"); n == 0 {
		t.Fatal("no SYNC page was cut by bytes")
	}
}

// TestReadinessFollowsRedis (ZL-M6): with Redis paused every node stays alive but stops being
// ready, and says why; unpaused, all are ready again.
func TestReadinessFollowsRedis(t *testing.T) {
	c := newCluster(t)
	c.up()
	compose(t, "pause", "redis")
	defer func() { // safety net if an assertion fails while paused; unpausing twice is an error
		cmd := exec.Command("docker", "compose", "unpause", "redis")
		cmd.Dir = root
		cmd.Run()
	}()
	for _, u := range []string{coreURL(1) + "/readyz", adminURL(1) + "/readyz"} {
		eventually(t, 10*time.Second, u+" not ready, naming redis", func() bool {
			code, body := httpGet(u, nil)
			return code == http.StatusServiceUnavailable && strings.Contains(body, `"redis"`)
		})
		if code, _ := httpGet(strings.Replace(u, "readyz", "healthz", 1), nil); code != http.StatusOK {
			t.Fatalf("%s: healthz %d while Redis is paused, want 200 (alive, just not ready)", u, code)
		}
	}
	compose(t, "unpause", "redis")
	for _, n := range []string{"core-1", "core-2", "cs-1", "cs-2"} {
		c.waitReady(n)
	}
}

// TestResubscribeResyncs (ZL-M6, audit C2): Redis drops every pub/sub connection. The CSes
// re-subscribe and hang up their sockets; bob reconnects and still gets the next message.
func TestResubscribeResyncs(t *testing.T) {
	c := newCluster(t)
	c.up()
	alice := c.cli("alice", "phone", []string{"cs-1"})
	bob := c.cli("bob", "pc", []string{"cs-2"})
	if err := rdb.Do(context.Background(), "CLIENT", "KILL", "TYPE", "pubsub").Err(); err != nil {
		t.Fatal(err)
	}
	bob.expect(`· disconnected from`, 10*time.Second)
	bob.expect(`· connected to e2e-cs-2`, 30*time.Second)
	alice.sendOK(1, "after-resubscribe")
	bob.expect(`alice@phone: after-resubscribe`, 10*time.Second)
}

// TestStartupGuards (ZL-M6, audits A4 A6): a duplicate core name and a duplicate CS name refuse
// to start, and so do the flags that went away with Kafka (--bus, --kafka): they must fail
// loudly, not be silently ignored.
func TestStartupGuards(t *testing.T) {
	c := newCluster(t)
	c.up()
	if out := c.startFailing("dup-core", "core", "--node", "e2e-core-1", "--listen", fmt.Sprintf("127.0.0.1:%d", corePort(3)),
		"--media-dir", t.TempDir()); !strings.Contains(out, "already used") {
		t.Fatalf("duplicate core name: %s", out)
	}
	if out := c.startFailing("dup-cs", "cs", "--node", "e2e-cs-1", "--listen", fmt.Sprintf("127.0.0.1:%d", csPort(3)),
		"--core", coreURL(1)); !strings.Contains(out, "already uses node name") {
		t.Fatalf("duplicate CS name: %s", out)
	}
	if out := c.startFailing("removed-bus", "core", "--node", "e2e-core-3", "--listen", fmt.Sprintf("127.0.0.1:%d", corePort(3)),
		"--media-dir", t.TempDir(), "--bus", "direct"); !strings.Contains(out, "flag provided but not defined: -bus") {
		t.Fatalf("removed --bus flag: %s", out)
	}
	if out := c.startFailing("removed-kafka", "core", "--node", "e2e-core-3", "--listen", fmt.Sprintf("127.0.0.1:%d", corePort(3)),
		"--media-dir", t.TempDir(), "--kafka", "localhost:1"); !strings.Contains(out, "flag provided but not defined: -kafka") {
		t.Fatalf("removed --kafka flag: %s", out)
	}
	for _, flag := range []struct{ name, value string }{
		{"lease", "redis"}, {"etcd", "http://localhost:1"}, {"pg-replica", "postgres://localhost/unused"},
	} {
		if out := c.startFailing("removed-"+flag.name, "core", "--node", "e2e-core-3",
			"--listen", fmt.Sprintf("127.0.0.1:%d", corePort(3)), "--media-dir", t.TempDir(), "--"+flag.name, flag.value); !strings.Contains(out, "flag provided but not defined: -"+flag.name) {
			t.Fatalf("removed --%s flag: %s", flag.name, out)
		}
	}

}

// TestBodyLimitsOverHTTP (ZL-M6, audit S2/S5) against a real core: a 2 MiB SYNC body and an
// over-long client_msg_id are final 400s.
func TestBodyLimitsOverHTTP(t *testing.T) {
	c := newCluster(t)
	c.start("core-1")
	post := func(path, body string) int {
		req, _ := http.NewRequest(http.MethodPost, coreURL(1)+path, strings.NewReader(body))
		req.Header.Set("X-Chat-User", "alice")
		req.Header.Set("X-Chat-Device", "phone")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	if code := post("/read", `{"conv_id":1,"x":"`+strings.Repeat("a", 2<<20)+`"}`); code != http.StatusBadRequest {
		t.Fatalf("2 MiB READ = %d, want 400", code)
	}
	if code := post("/send", `{"conv_id":1,"client_msg_id":"`+strings.Repeat("a", 65)+`","body":"x"}`); code != http.StatusBadRequest {
		t.Fatalf("65-byte client_msg_id = %d, want 400", code)
	}
}
