// Package testenv gives integration tests a clean Postgres and Redis.
//
// Tests that need real infrastructure call these helpers; when ZALO_PG / ZALO_REDIS are not
// set they t.Skip instead of failing, so `go test ./...` on a laptop without Docker still
// runs the pure unit tests. Tests share one database, so run them with `go test -p 1`.
package testenv

import (
	"context"
	"net/url"
	"os"
	"strconv"
	"strings"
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
// ZALO_TEST_DB and ZALO_TEST_REDIS_DB move them, so two `go test` runs can work side by side
// (say, a package's tests while the full gate runs) without truncating each other's rows. Never
// point them at the demo's database (zalo) or Redis DB 0.
var (
	TestDB      = envOr("ZALO_TEST_DB", "zalo_test")
	TestRedisDB = envIntOr("ZALO_TEST_REDIS_DB", 1)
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
// ZALO_PG), after resetting it to "schema + seed, no messages, every fencing epoch back to 0".
// Each test starts from the same known state.
func PGURL(t *testing.T) string {
	t.Helper()
	base := os.Getenv("ZALO_PG")
	if base == "" {
		t.Skip("ZALO_PG not set; run `docker compose up -d` and export ZALO_PG")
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
		// audit_log refuses TRUNCATE (ZL-M7); the owner can switch that off, which is exactly the
		// power its hash chain exists to expose. Tests need a clean log, so they use it.
		"ALTER TABLE audit_log DISABLE TRIGGER USER",
		"TRUNCATE messages, outbox, media, media_chunks, media_jobs, audit_log, e2e_devices, e2e_prekeys, e2e_mail, e2e_convs",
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
func URL(t *testing.T) string {
	t.Helper()
	u, err := testURL(os.Getenv("ZALO_PG"))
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
	addr := os.Getenv("ZALO_REDIS")
	if addr == "" {
		t.Skip("ZALO_REDIS not set; run `docker compose up -d` and export ZALO_REDIS")
	}
	rdb := redis.NewClient(&redis.Options{Addr: addr, DB: TestRedisDB})
	if err := rdb.FlushDB(context.Background()).Err(); err != nil {
		t.Fatalf("flush redis: %v", err)
	}
	t.Cleanup(func() { rdb.Close() })
	return rdb
}

// Kafka returns the brokers in ZALO_KAFKA, or skips the test. The skip message is loud on
// purpose: an unset ZALO_PG once made integration tests print "ok" without running (HANDOFF).
func Kafka(t *testing.T) []string {
	t.Helper()
	v := os.Getenv("ZALO_KAFKA")
	if v == "" {
		t.Skip("ZALO_KAFKA not set: this Kafka test did NOT run. Start `docker compose --profile kafka up -d --wait` " +
			"and export ZALO_KAFKA=localhost:59092,localhost:59093,localhost:59094")
	}
	return strings.Split(v, ",")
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

// ReplicaURL returns the test database's URL on the read replica (ZL-M8), from ZALO_PG_REPLICA
// (e.g. postgres://zalo:zalo@localhost:55433/zalo with `docker compose --profile replica up`).
// The replica copies the whole cluster, so the test database is there too, ~2s behind (its
// recovery_min_apply_delay). Skips, saying so, when the variable is unset.
func ReplicaURL(t *testing.T) string {
	t.Helper()
	base := os.Getenv("ZALO_PG_REPLICA")
	if base == "" {
		t.Skip("ZALO_PG_REPLICA not set: this replica test did NOT run. Start `docker compose --profile replica up -d --wait` and export ZALO_PG_REPLICA=postgres://zalo:zalo@localhost:55433/zalo")
	}
	u, err := url.Parse(base)
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + TestDB
	return u.String()
}

// EtcdURL returns ZALO_ETCD (e.g. http://127.0.0.1:52379 with `docker compose --profile etcd
// up`), or skips, saying so, when it is unset (ZL-M8).
func EtcdURL(t *testing.T) string {
	t.Helper()
	u := os.Getenv("ZALO_ETCD")
	if u == "" {
		t.Skip("ZALO_ETCD not set: this etcd test did NOT run. Start `docker compose --profile etcd up -d --wait` and export ZALO_ETCD=http://127.0.0.1:52379")
	}
	return u
}
