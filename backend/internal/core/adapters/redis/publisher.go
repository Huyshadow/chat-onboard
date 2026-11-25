package redis

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/huydang/backend/internal/contract/presence"
	"github.com/huydang/backend/internal/contract/proto"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/platform/observability/trace"
	goredis "github.com/redis/go-redis/v9"
)

// Publisher writes the core → CS envelopes: one PUBLISH per CS node, all in one pipeline (the
// "one PUBLISH per node" half of edge ⑪, shared by messages and receipts).
type Publisher struct{ rdb *goredis.Client }

var _ appdelivery.Publisher = (*Publisher)(nil)

// NewPublisher builds a Publisher on rdb. The channel name carries rdb's DB number, so a test
// core on DB 12 never reaches the demo's CS on DB 0.
func NewPublisher(rdb *goredis.Client) *Publisher { return &Publisher{rdb: rdb} }

// PublishReceipt sends rc to each node with that node's targets.
func (p *Publisher) PublishReceipt(ctx context.Context, rc chat.ReceiptState, byNode map[string][]appdelivery.Target) error {
	r := httpchat.ReceiptToContract(rc)
	return p.publish(ctx, byNode, proto.Envelope{Receipt: &r})
}

// PublishPush sends each node its devices' new queue entries (PUSH), one envelope per node.
func (p *Publisher) PublishPush(ctx context.Context, byNode map[string][]appdelivery.DevicePush) error {
	envs := make(map[string]proto.Envelope, len(byNode))
	for node, pushes := range byNode {
		env := proto.Envelope{Pushes: make([]proto.DevicePush, len(pushes)), Trace: trace.From(ctx)}
		for i, x := range pushes {
			env.Pushes[i] = proto.DevicePush{User: x.User, Device: x.Device, Entries: httpchat.EntriesToContract(x.Entries)}
		}
		envs[node] = env
	}
	return p.send(ctx, envs)
}

// PublishSyncNeeded tells each node which of its devices must PULL (SYNC_NEEDED).
func (p *Publisher) PublishSyncNeeded(ctx context.Context, byNode map[string][]appdelivery.Target) error {
	envs := make(map[string]proto.Envelope, len(byNode))
	for node, targets := range byNode {
		envs[node] = proto.Envelope{SyncNeeded: protoTargets(targets)}
	}
	return p.send(ctx, envs)
}

func protoTargets(ts []appdelivery.Target) []proto.Target {
	out := make([]proto.Target, len(ts))
	for i, t := range ts {
		out[i] = proto.Target{User: t.User, Device: t.Device}
	}
	return out
}

func (p *Publisher) publish(ctx context.Context, byNode map[string][]appdelivery.Target, env proto.Envelope) error {
	envs := make(map[string]proto.Envelope, len(byNode))
	for node, targets := range byNode {
		e := env
		e.Targets = protoTargets(targets)
		envs[node] = e
	}
	return p.send(ctx, envs)
}

// send publishes one envelope per node, all in one round trip.
func (p *Publisher) send(ctx context.Context, envs map[string]proto.Envelope) error {
	if len(envs) == 0 {
		return nil
	}
	var errs []error
	pipe := p.rdb.Pipeline()
	for node, env := range envs {
		payload, err := json.Marshal(env)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		pipe.Publish(ctx, presence.DeliveryChannel(p.rdb.Options().DB, node), payload)
	}
	cmds, _ := pipe.Exec(ctx)
	for _, c := range cmds {
		if err := c.Err(); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}
