package router

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/metrics"
	"github.com/huydang/backend/internal/store"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// replicaCore starts a core whose SYNC reads from the replica.
func replicaCore(t *testing.T, e *env) string {
	t.Helper()
	rep, err := store.Open(context.Background(), testenv.ReplicaURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(rep.Close)
	caughtUp(t, testenv.ReplicaURL(t))
	srv, _, _ := e.startCoreConf(t, "core-1", func(c *Config) { c.Replica = rep })
	return srv.URL
}

// caughtUp waits until the replica has replayed everything the primary had written when it was
// called. Checking "the replica shows 0 messages" is NOT enough: with a 2s apply delay the
// replica can show 0 because it hasn't applied the previous test's INSERT yet, then apply it,
// and only later the reset. Positions in the WAL (LSNs) are the only honest "caught up".
func caughtUp(t *testing.T, replicaURL string) {
	t.Helper()
	ctx := context.Background()
	primary, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer primary.Close(ctx)
	replica, err := pgx.Connect(ctx, replicaURL)
	if err != nil {
		t.Fatal(err)
	}
	defer replica.Close(ctx)
	var target string
	if err := primary.QueryRow(ctx, `SELECT pg_current_wal_lsn()::text`).Scan(&target); err != nil {
		t.Fatal(err)
	}
	testenv.Eventually(t, 20*time.Second, "the replica to replay up to "+target, func() bool {
		var ok bool
		err := replica.QueryRow(ctx, `SELECT pg_last_wal_replay_lsn() >= $1::pg_lsn`, target).Scan(&ok)
		return err == nil && ok
	})
}

// TestSyncReadsYourWrites (ZL-M8, handbook ch09 "replica lag risk: read-your-writes"): alice
// sends and immediately SYNCs. The replica is ~2s behind, so a SYNC served only by it would come
// back empty: alice's own message, ACKed a moment ago, would look lost. The core compares the
// replica's page with the primary's last seq and reads the primary when the replica is behind.
func TestSyncReadsYourWrites(t *testing.T) {
	e := newEnv(t)
	url := replicaCore(t, e)
	before := metrics.SyncPrimaryFallback.Value()
	var ack proto.AckMsg
	if code := post(t, url, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "ryw-1", Body: "mine"}, &ack); code != http.StatusOK {
		t.Fatalf("send = %d", code)
	}
	var page proto.SyncResultMsg
	post(t, url, "/sync", "alice", "phone", proto.SyncMsg{ConvID: 1}, &page)
	if len(page.Messages) != 1 || page.Messages[0].Seq != ack.Seq {
		t.Fatalf("SYNC right after SEND = %+v, want my message #%d", page.Messages, ack.Seq)
	}
	if metrics.SyncPrimaryFallback.Value() != before+1 {
		t.Fatal("the page did not come from the primary although the replica was behind")
	}
}

// TestSyncServedByReplicaWhenFresh: once the replica has caught up, SYNC pages come from it and
// the primary only answers one index lookup (MAX(seq)): that is the read load the replica takes.
func TestSyncServedByReplicaWhenFresh(t *testing.T) {
	e := newEnv(t)
	url := replicaCore(t, e)
	post(t, url, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "old-1", Body: "old"}, nil)
	caughtUp(t, testenv.ReplicaURL(t))
	before := metrics.SyncFromReplica.Value()
	var page proto.SyncResultMsg
	post(t, url, "/sync", "bob", "pc", proto.SyncMsg{ConvID: 1}, &page)
	if len(page.Messages) != 1 || metrics.SyncFromReplica.Value() != before+1 {
		t.Fatalf("page = %+v, replica reads %d→%d; want the message, served by the replica",
			page.Messages, before, metrics.SyncFromReplica.Value())
	}
}
