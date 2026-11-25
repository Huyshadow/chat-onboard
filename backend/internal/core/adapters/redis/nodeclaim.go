package redis

import (
	"context"
	"errors"
	"strconv"
	"time"

	goredis "github.com/redis/go-redis/v9"
)

// ErrNodeTaken means another live core holds this Snowflake node id. Two cores minting with one
// node id could hand out the same server_id, so the second one must not start.
var ErrNodeTaken = errors.New("snowflake node id is held by another core")

// NodeClaim is the Snowflake node-id claim: snowflake:node:<id> = holder, with a TTL the core
// renews with its heartbeat. It is a liveness lock, the same shape as the lease scripts.
type NodeClaim struct {
	rdb *goredis.Client
	ttl time.Duration
}

// NewNodeClaim returns the claim over rdb; a claim not renewed within ttl runs out.
func NewNodeClaim(rdb *goredis.Client, ttl time.Duration) *NodeClaim {
	return &NodeClaim{rdb: rdb, ttl: ttl}
}

func nodeKey(node int) string { return "snowflake:node:" + strconv.Itoa(node) }

// Claim takes node for holder, or returns ErrNodeTaken.
func (c *NodeClaim) Claim(ctx context.Context, node int, holder string) error {
	ok, err := c.rdb.SetNX(ctx, nodeKey(node), holder, c.ttl).Result()
	if err != nil {
		return err
	}
	if !ok {
		return ErrNodeTaken
	}
	return nil
}

// Renew extends holder's claim; false means it ran out and may now be someone else's.
func (c *NodeClaim) Renew(ctx context.Context, node int, holder string) (bool, error) {
	n, err := renewScript.Run(ctx, c.rdb, []string{nodeKey(node)}, holder, c.ttl.Milliseconds()).Int()
	return n == 1, err
}

// Release frees the claim if holder still has it (graceful shutdown).
func (c *NodeClaim) Release(ctx context.Context, node int, holder string) error {
	return releaseScript.Run(ctx, c.rdb, []string{nodeKey(node)}, holder).Err()
}
