package redis

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"

	"github.com/huydang/backend/internal/contract/presence"
	"github.com/huydang/backend/internal/contract/proto"
	goredis "github.com/redis/go-redis/v9"
)

// CheckNodeFree refuses to start a second CS under a node name that is already live (ZL-M6,
// audit A4): both would subscribe to cs:<node>, both would write every DELIVER meant for the
// other's sockets... and each would drop the ones it doesn't hold, so delivery would work by
// accident, half the time. A live CS is one with a subscriber on its channel; a CS killed with
// -9 has none (the kernel closes its socket), so a quick restart is never blocked, while a
// frozen one still is, correctly.
func CheckNodeFree(ctx context.Context, rdb *goredis.Client, node string) error {
	ch := presence.DeliveryChannel(rdb.Options().DB, node)
	n, err := rdb.PubSubNumSub(ctx, ch).Result()
	if err != nil {
		return err
	}
	if n[ch] > 0 {
		return fmt.Errorf("a live CS already uses node name %q (it is subscribed to %s); pick another --node", node, ch)
	}
	return nil
}

// Subscriber reads this node's delivery channel (edge ⑪, receiving side).
type Subscriber struct {
	rdb  *goredis.Client
	node string
}

// NewSubscriber listens on the channel of node, in the DB rdb uses.
func NewSubscriber(rdb *goredis.Client, node string) *Subscriber {
	return &Subscriber{rdb: rdb, node: node}
}

// Revocations answers "was this session revoked?" from the deny key the auth service leaves for
// the rest of an access token's life (auth:revoked:<sid>, core/adapters/authsvc.RevokedKey). The
// CS checks it at HELLO, so a revoked session's still-valid token cannot open a new socket.
type Revocations struct{ rdb *goredis.Client }

// NewRevocations checks the deny keys in the DB rdb uses.
func NewRevocations(rdb *goredis.Client) *Revocations { return &Revocations{rdb: rdb} }

// Revoked reports whether sid has a deny key. An error means "unknown", never "not revoked": the
// caller fails closed.
func (r *Revocations) Revoked(ctx context.Context, sid string) (bool, error) {
	n, err := r.rdb.Exists(ctx, "auth:revoked:"+sid).Result()
	return n > 0, err
}

// Subscribe subscribes to this node's delivery channel and to proto.ChannelAuthRevoked, waits for
// Redis to confirm both, then reads them on its own goroutine: deliver gets each fan-out Envelope
// in order, revoked gets each revoked session id, resubscribed is called
// whenever go-redis has re-established a dropped pub/sub connection (ZL-M6, audit C2). Every
// PUBLISH in between reached nobody, yet returned no error, so the publisher deleted its outbox
// row and the sockets, still open, never noticed a gap. A subscription confirmation after the
// first one is the only trace of that. done is closed when the channel has ended (after Close).
//
// Subscribing FIRST matters (the CS calls this before it accepts a socket): a client that connects
// and registers before we listen could have messages published to a channel nobody reads yet.
func (s *Subscriber) Subscribe(ctx context.Context, deliver func(proto.Envelope), revoked func(sid string), resubscribed func()) (io.Closer, <-chan struct{}, error) {
	delivery := presence.DeliveryChannel(s.rdb.Options().DB, s.node)
	sub := s.rdb.Subscribe(ctx, delivery, proto.ChannelAuthRevoked)
	for i := 0; i < 2; i++ { // one confirmation per channel
		if _, err := sub.Receive(ctx); err != nil {
			sub.Close()
			return nil, nil, err
		}
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		pump(sub, delivery, deliver, revoked, resubscribed)
	}()
	return sub, done, nil
}

// pump decodes the pub/sub stream. A payload that is not an Envelope is logged and skipped; any
// other pub/sub traffic is ignored. Only the delivery channel's confirmation means a gap: a missed
// revocation is covered by the same hang-up, because the clients that reconnect are checked
// against the deny key at HELLO.
func pump(sub *goredis.PubSub, delivery string, deliver func(proto.Envelope), revoked func(string), resubscribed func()) {
	for v := range sub.ChannelWithSubscriptions() {
		if sc, ok := v.(*goredis.Subscription); ok {
			if sc.Kind == "subscribe" && sc.Channel == delivery {
				resubscribed()
			}
			continue
		}
		m, ok := v.(*goredis.Message)
		if !ok {
			continue
		}
		if m.Channel == proto.ChannelAuthRevoked {
			revoked(m.Payload)
			continue
		}
		var env proto.Envelope
		if err := json.Unmarshal([]byte(m.Payload), &env); err != nil {
			slog.Warn("bad envelope", "err", err)
			continue
		}
		deliver(env)
	}
}
