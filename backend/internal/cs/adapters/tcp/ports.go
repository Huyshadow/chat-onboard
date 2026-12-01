package tcp

import (
	"context"
	"io"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// Presence records which node holds a device's socket (edge ③). cs/adapters/redis implements it on
// the Redis hash the core reads through contract/presence. Every call names the node, because the
// answer to "who owns this entry?" is a compare against it.
type Presence interface {
	// Register claims the device for node and (re)starts the TTL: HELLO claims.
	Register(ctx context.Context, user, device, node string) error
	// Refresh is the PING-time heartbeat: it never takes a device from another node.
	Refresh(ctx context.Context, user, device, node string) error
	// Unregister removes the entry, but only if node still owns it.
	Unregister(ctx context.Context, user, device, node string) error
}

// Revocations says whether an account session was revoked (logout, refresh-token reuse, operator
// disable). The error case means "could not tell": HELLO then refuses with retry.
type Revocations interface {
	Revoked(ctx context.Context, sid string) (bool, error)
}

// AccountLimiter is the per-account SEND budget (Ruling R4), shared by every device of a user on
// every CS. Take spends n messages of user's budget, all or none; when they don't fit it reports
// how long until they might.
type AccountLimiter interface {
	Take(ctx context.Context, user string, n int) (ok bool, wait time.Duration)
}

// Subscriber reads this node's delivery channel (edge ⑪, receiving side) and the shared revocation
// channel. Subscribe returns once both subscriptions are confirmed, so the CS can start accepting sockets knowing no message will be
// published to a channel nobody reads. After that deliver is called for every fan-out Envelope, in
// order, revoked with each revoked session id, and resubscribed whenever the underlying connection was re-established (messages
// published meanwhile are lost). The returned channel is closed when the subscription has ended;
// closing the io.Closer ends it.
type Subscriber interface {
	Subscribe(ctx context.Context, deliver func(proto.Envelope), revoked func(sid string), resubscribed func()) (io.Closer, <-chan struct{}, error)
}
