// Package authsvc holds the pieces of the login service that other roles share. Today that is
// Announce: `chat user disable` (a CLI) and the auth HTTP service (logout, refresh-token reuse)
// must tell the CS nodes about a revoked session in exactly the same way.
package authsvc

import (
	"context"
	"fmt"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/redis/go-redis/v9"
)

// RevokedTTL is how long a revoked session id stays refused at HELLO: the 15-minute access token
// lifetime plus a minute of slack. After that every access token the session ever signed has
// expired on its own, so the key has nothing left to deny. It is derived from DefaultAccessTTL,
// not repeated, and New refuses a longer AccessTTL, so the two cannot drift apart.
const RevokedTTL = DefaultAccessTTL + time.Minute // 960 s

// RevokedKey is the Redis key the CS checks at HELLO. Exported so the CS and the tests build it
// the same way instead of repeating the string.
func RevokedKey(sid string) string { return "auth:revoked:" + sid }

// Announce tells the CS fleet that session sid is over. Order matters: the deny key is written
// first, so a HELLO that races the kick (an access token copied before logout, replayed while the
// publish is in flight) is already refused when it arrives; the publish then closes the sockets
// that are open now. Either step failing is an error: a revocation that reached Postgres but not
// the CS must be visible to the operator, not silently half-sent. The pub/sub message is not
// durable, so a CS that was down misses it; the token's own expiry is the backstop (spec §5).
func Announce(ctx context.Context, rdb *redis.Client, sid string) error {
	if err := rdb.Set(ctx, RevokedKey(sid), 1, RevokedTTL).Err(); err != nil {
		return fmt.Errorf("mark session %s revoked: %w", sid, err)
	}
	if err := rdb.Publish(ctx, proto.ChannelAuthRevoked, sid).Err(); err != nil {
		return fmt.Errorf("publish kick for session %s: %w", sid, err)
	}
	return nil
}
