// Package presence is the contract between the core (which looks sessions up and publishes to
// CS nodes) and the connection server (which registers sockets): where a device's session is
// recorded in Redis and what a CS node's delivery channel is called. Both sides compile against
// this file, so the two names cannot drift apart.
package presence

import (
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// TTL is how long an entry survives without a heartbeat. The client PINGs every 10s and the
// CS refreshes on each PING, so 30s tolerates two lost heartbeats before the entry expires.
const TTL = 30 * time.Second

// Session is one connected device and the CS node holding its socket.
type Session struct {
	Device string
	Node   string
}

// SessionsKey builds sess:{user}, one HASH per user: device → node. The braces are a Redis
// Cluster hash tag: every key with {bob} lands on the same shard, so inbox, cursor and session
// ops for one user stay single-shard.
func SessionsKey(user string) string {
	return "sess:{" + user + "}"
}

// HeadKey builds qhead:{user}:{device}: the device's newest queue action_id, written by the core's
// fan-out worker and read by the CS for PONG. The {user} hash tag keeps it on the shard of the
// user's session hash, so one script can refresh presence and read the head together.
func HeadKey(user, device string) string {
	return "qhead:{" + user + "}:" + device
}

// DeliveryChannel names the pub/sub channel a CS node listens on when its Redis client uses DB
// db (see proto.ChannelIn for why the DB number is part of the name). The core publishes
// envelopes to it; the CS subscribes to it.
func DeliveryChannel(db int, node string) string {
	return proto.ChannelIn(db, node)
}
