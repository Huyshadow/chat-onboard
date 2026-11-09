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

// Subscribe subscribes to this node's delivery channel, waits for Redis to confirm, then reads the
// channel on its own goroutine: deliver gets each fan-out Envelope in order, resubscribed is called
// whenever go-redis has re-established a dropped pub/sub connection (ZL-M6, audit C2). Every
// PUBLISH in between reached nobody, yet returned no error, so the publisher deleted its outbox
// row and the sockets, still open, never noticed a gap. A subscription confirmation after the
// first one is the only trace of that. done is closed when the channel has ended (after Close).
//
// Subscribing FIRST matters (the CS calls this before it accepts a socket): a client that connects
// and registers before we listen could have messages published to a channel nobody reads yet.
func (s *Subscriber) Subscribe(ctx context.Context, deliver func(proto.Envelope), resubscribed func()) (io.Closer, <-chan struct{}, error) {
	sub := s.rdb.Subscribe(ctx, presence.DeliveryChannel(s.rdb.Options().DB, s.node))
	if _, err := sub.Receive(ctx); err != nil {
		return nil, nil, err
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		pump(sub, deliver, resubscribed)
	}()
	return sub, done, nil
}

// pump decodes the pub/sub stream. A payload that is not an Envelope is logged and skipped; any
// other pub/sub traffic is ignored.
func pump(sub *goredis.PubSub, deliver func(proto.Envelope), resubscribed func()) {
	for v := range sub.ChannelWithSubscriptions() {
		if sc, ok := v.(*goredis.Subscription); ok {
			if sc.Kind == "subscribe" {
				resubscribed()
			}
			continue
		}
		m, ok := v.(*goredis.Message)
		if !ok {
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
