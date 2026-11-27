// Package postgres is the core unit's durable data plane in Postgres: the Conversation Log, the
// Dedupe window and the fencing check. Each repository is one file; Pool owns the connections
// they share.
package postgres

import (
	"context"
	"errors"
	"strconv"
	"strings"

	"github.com/huydang/backend/migrations"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Pool is a connection pool. All methods are safe for concurrent use.
type Pool struct {
	pgx *pgxpool.Pool
	// beforeReadCommit, when set (tests only), runs in AppendRead after the read update and
	// before COMMIT; an error rolls the whole READ back.
	beforeReadCommit func(context.Context, pgx.Tx) error
}

// Open connects a pool and pings it, so a wrong URL fails at startup, not on the first SEND.
func Open(ctx context.Context, url string) (*Pool, error) {
	if url == "" {
		return nil, errors.New("postgres URL is empty: set CHAT_PG (backend/.env; see .env.example)")
	}
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return &Pool{pgx: pool}, nil
}

// WithPoolMax returns url with pgx's pool_max_conns set to n (0 leaves pgx's default,
// max(4, NumCPU)). The pool size is the "L" of Little's Law (ZL-M7 A4): at λ commits per second
// that each hold a connection for W, the pool needs λ×W connections, and beyond that requests
// queue inside Acquire, which PoolStats makes visible.
func WithPoolMax(url string, n int) string {
	if n <= 0 {
		return url
	}
	base, query, _ := strings.Cut(url, "?")
	param := "pool_max_conns=" + strconv.Itoa(n)
	if query == "" {
		return base + "?" + param
	}
	return base + "?" + param + "&" + query
}

// PoolStats is the pool's saturation, published on /debug/vars as "pg_pool" (ZL-M7 A4):
// acquired vs max is utilisation; empty_acquires counts requests that found no free connection
// and had to wait, and empty_wait_ms is how long they waited in total. A rising wait with a flat
// commit rate is the signature of a slow query eating the pool.
func (p *Pool) PoolStats() map[string]any {
	st := p.pgx.Stat()
	return map[string]any{
		"max":            st.MaxConns(),
		"acquired":       st.AcquiredConns(),
		"idle":           st.IdleConns(),
		"total":          st.TotalConns(),
		"acquires":       st.AcquireCount(),
		"empty_acquires": st.EmptyAcquireCount(),
		"empty_wait_ms":  st.EmptyAcquireWaitTime().Milliseconds(),
		"canceled":       st.CanceledAcquireCount(),
	}
}

// Ping checks that Postgres answers (the core's readiness check, ZL-M6).
func (p *Pool) Ping(ctx context.Context) error { return p.pgx.Ping(ctx) }

// Close releases all pooled connections.
func (p *Pool) Close() { p.pgx.Close() }

// Migrate applies the embedded schema. It is idempotent, so `chat migrate` is safe to rerun.
func (p *Pool) Migrate(ctx context.Context) error {
	_, err := p.pgx.Exec(ctx, migrations.SQL)
	return err
}

// PartitionCount returns how many fencing rows partition_epoch has. It must equal
// sequencer.Partitions; the core checks that at startup (ZL-M6, audit A6), because the number 16
// lives in both Go and the SQL seed.
func (p *Pool) PartitionCount(ctx context.Context) (int, error) {
	var n int
	err := p.pgx.QueryRow(ctx, `SELECT count(*) FROM partition_epoch`).Scan(&n)
	return n, err
}

// PartitionEpoch returns the highest epoch Postgres has accepted for partition p. When a
// write is fenced, the Router passes this to Leases.Fenced so the Redis epoch counter can be
// moved past it (they drift apart if Redis loses data).
func (p *Pool) PartitionEpoch(ctx context.Context, part int) (int64, error) {
	var e int64
	err := p.pgx.QueryRow(ctx, `SELECT epoch FROM partition_epoch WHERE partition = $1`, part).Scan(&e)
	return e, err
}
