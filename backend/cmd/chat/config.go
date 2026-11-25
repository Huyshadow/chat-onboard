package main

import (
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"
)

// env returns an environment variable or a default.
func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

// pgURL and redisClient centralize connection settings for every role. CHAT_PG has no default:
// it carries credentials, so it comes from the environment (backend/.env, which run.sh loads)
// and postgres.Open reports it when missing. CHAT_REDIS_DB (ZL-M6) picks the Redis database, so
// tests and the e2e suite run real processes without touching the demo's data in DB 0.
func pgURL() string {
	return os.Getenv("CHAT_PG")
}

// redisClient: see pgURL. CHAT_REDIS (host:port) has no default either: go-redis would quietly use
// localhost:6379, a different Redis from the demo's, so a missing value is an error. An unset
// CHAT_REDIS_DB selects database 0.
func redisClient() (*redis.Client, error) {
	addr := os.Getenv("CHAT_REDIS")
	if addr == "" {
		return nil, errors.New("CHAT_REDIS is not set (backend/.env; see .env.example)")
	}
	db, _ := strconv.Atoi(os.Getenv("CHAT_REDIS_DB"))
	// ContextTimeoutEnabled (ZL-M6, found by the e2e suite): go-redis ignores context deadlines
	// unless told otherwise, so with Redis paused a 1s readiness check hung for the full read
	// timeout times every retry, and the 2s Release deadline and 10s fan-out budget were never
	// enforced. Every deadline this code sets on a Redis call is meant to hold.
	return redis.NewClient(&redis.Options{Addr: addr, DB: db, ContextTimeoutEnabled: true}), nil
}

// newServer builds the core's HTTP server with the timeouts a client-facing server needs (ZL-M6,
// audit S3). Since ZL-M3 clients reach /media/* directly, so a slowloris that trickles headers,
// or thousands of idle keep-alive sockets, would otherwise hold goroutines and file descriptors
// forever. There is deliberately no ReadTimeout: a 512 KiB chunk PUT on a slow link may
// legitimately take longer than any fixed bound, and the chunk size already caps its body.
func newServer(addr string, h http.Handler) *http.Server {
	return &http.Server{Addr: addr, Handler: h,
		ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 64 << 10}
}

// setLogger tags every log line of this process with its node and role (ZL-M6). Before, the
// router, fan-out and relay logs carried no node, so the merged logs of two cores could not tell
// which one had failed.
func setLogger(node, role string) {
	opts := &slog.HandlerOptions{}
	if os.Getenv("CHAT_LOG") == "debug" { // ZL-M7 A19: per-message trace lines (send, forwarding, appended, delivered)
		opts.Level = slog.LevelDebug
	}
	slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, opts)).With("node", node, "role", role))
}

// parseNodeID reads this core's Snowflake node (0-15), from --node-id or CHAT_NODE_ID. It has no
// default: two cores that both fell back to one default would mint the same server_ids.
func parseNodeID(v string) (int, error) {
	n, err := strconv.Atoi(v)
	if err != nil || n < 0 || n > 15 {
		return 0, fmt.Errorf("node id %q: want a number 0-15 (--node-id or CHAT_NODE_ID), unique per running core", v)
	}
	return n, nil
}
