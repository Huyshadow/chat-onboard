// Package testenv gives integration tests a clean Postgres and Redis.
//
// Tests that need real infrastructure call these helpers; when CHAT_PG / CHAT_REDIS are not
// set they t.Skip instead of failing, so `go test ./...` on a laptop without Docker still
// runs the pure unit tests. Tests share one database, so run them with `go test -p 1`.
package testenv

import (
	"context"
	"fmt"
	"math/rand/v2"
	"net/url"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/huydang/backend/migrations"
	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
)

// TestDB and TestRedisDB keep tests away from the demo's data. Tests TRUNCATE and FLUSHDB on
// every run; pointing them at the demo database once wiped the demo's messages and left a
// hole in a conversation's seq (the cause of the SYNC storm fixed in ZL-M2).
//
// CHAT_TEST_DB and CHAT_TEST_REDIS_DB move them, so two `go test` runs can work side by side
// (say, a package's tests while the full gate runs) without truncating each other's rows. Never
// point them at the demo's database (chat) or Redis DB 0.
var (
	TestDB      = envOr("CHAT_TEST_DB", "chat_test")
	TestRedisDB = envIntOr("CHAT_TEST_REDIS_DB", 1)
)

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func envIntOr(key string, def int) int {
	if n, err := strconv.Atoi(os.Getenv(key)); err == nil {
		return n
	}
	return def
}

// PGURL returns a URL for the test database (created on first use, next to the database in
// CHAT_PG), after resetting it to "schema + seed, no messages, every fencing epoch back to 0".
// Each test starts from the same known state.
func PGURL(t testing.TB) string {
	t.Helper()
	base := os.Getenv("CHAT_PG")
	if base == "" {
		t.Skip("CHAT_PG not set; run `docker compose up -d` and export CHAT_PG")
	}
	url, err := testURL(base)
	if err != nil {
		t.Fatalf("test database: %v", err)
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	defer conn.Close(ctx)
	for _, q := range []string{
		migrations.SQL,
		// Migration 006 skips the historical seed on a rerun. Restore fixture members a test deleted.
		`INSERT INTO conv_members (conv_id, user_id) VALUES
			(1, 'alice'), (1, 'bob'), (2, 'alice'), (2, 'bob'), (2, 'carol')
			ON CONFLICT DO NOTHING`,
		// audit_log refuses TRUNCATE (ZL-M7); the owner can switch that off, which is exactly the
		// power its hash chain exists to expose. Tests need a clean log, so they use it.
		// react_ops is wiped with the messages it describes (it has no foreign key to them, so a
		// stale row would answer the next test's reuse of an id).
		"ALTER TABLE audit_log DISABLE TRIGGER USER",
		"TRUNCATE react_ops, messages, outbox, user_updates, user_pts, media, media_chunks, media_jobs, audit_log, auth_sessions, e2e_devices, e2e_prekeys, e2e_mail, e2e_convs",
		// v1/5: custom reacts (an owner) are test data; the seeded builtins stay.
		"DELETE FROM reacts WHERE owner_id IS NOT NULL",
		// conversations survives the TRUNCATE (members and chats are kept); a prune watermark belongs to the
		// react_ops rows that were just wiped, so it goes back to "never pruned".
		"UPDATE conversations SET react_pruned_seq = 0 WHERE react_pruned_seq <> 0",
		"ALTER TABLE audit_log ENABLE TRIGGER USER",
		"UPDATE partition_epoch SET epoch = 0",
	} {
		if _, err := conn.Exec(ctx, q); err != nil {
			t.Fatalf("reset postgres: %v", err)
		}
	}
	return url
}

// URL returns the test database URL WITHOUT resetting it, for helpers that must touch rows a
// test just wrote (PGURL would erase them).
func URL(t testing.TB) string {
	t.Helper()
	u, err := testURL(os.Getenv("CHAT_PG"))
	if err != nil {
		t.Fatalf("test database: %v", err)
	}
	return u
}

// testURL swaps the database name in base for TestDB, creating that database if needed.
func testURL(base string) (string, error) {
	cfg, err := pgx.ParseConfig(base)
	if err != nil {
		return "", err
	}
	ctx := context.Background()
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return "", err
	}
	defer conn.Close(ctx)
	var exists bool
	if err := conn.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1)`, TestDB).Scan(&exists); err != nil {
		return "", err
	}
	if !exists {
		if _, err := conn.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{TestDB}.Sanitize()); err != nil {
			return "", err
		}
	}
	u, err := url.Parse(base)
	if err != nil {
		return "", err
	}
	u.Path = "/" + TestDB
	return u.String(), nil
}

// Redis returns a client on an emptied Redis DB TestRedisDB (the demo uses DB 0). FLUSHDB wipes sessions, leases, inboxes, cursors
// and the epoch counters. Tests stay consistent because PGURL also resets Postgres epochs to
// 0; call both. (A Redis flush on its own is the drift that Leases.Fenced repairs.)
func Redis(t *testing.T) *redis.Client {
	t.Helper()
	addr := os.Getenv("CHAT_REDIS")
	if addr == "" {
		t.Skip("CHAT_REDIS not set; run `docker compose up -d` and export CHAT_REDIS")
	}
	rdb := redis.NewClient(&redis.Options{Addr: addr, DB: TestRedisDB})
	if err := rdb.FlushDB(context.Background()).Err(); err != nil {
		t.Fatalf("flush redis: %v", err)
	}
	t.Cleanup(func() { rdb.Close() })
	return rdb
}

// Eventually polls cond every 50ms until it holds or timeout passes, then fails the test with
// what. It is the one poll helper for every package (ZL-M6): four hand-rolled copies with
// different timeouts and intervals had drifted apart.
func Eventually(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out after %s waiting for: %s", timeout, what)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// Tag returns a token ("q<digits>z") that no earlier call, in this or any previous test run,
// has returned in practice. Tests use it to name accounts and search words, because the users
// table is never truncated: a repeated name makes CreateUser fail with "user already exists".
//
// It is random, not a clock: UnixNano()%1e9 looked unique but macOS's clock ticks in
// microseconds, so it had only 1e6 values, and the thousands of rows that pile up in the test
// database made a repeat a matter of weeks. 50 random bits make a repeat negligible; the fixed
// width keeps one tag from containing another, which the search tests rely on.
func Tag() string {
	return fmt.Sprintf("q%015dz", rand.Uint64N(1_000_000_000_000_000))
}
