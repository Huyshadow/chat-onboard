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

// PublishMessage sends m to each node with that node's targets. The message travels once per node;
// each target carries its own user's pts (v5), from which the CS builds that device's Update.
func (p *Publisher) PublishMessage(ctx context.Context, m chat.Message, byNode map[string][]appdelivery.Target) error {
	return p.publish(ctx, byNode, proto.Envelope{Msg: httpchat.MessageToContract(m), Kind: chat.UpdateKindOf(m.Kind),
		Trace: trace.From(ctx)})
}

// PublishReceipt sends rc to each node with that node's targets.
func (p *Publisher) PublishReceipt(ctx context.Context, rc chat.ReceiptState, byNode map[string][]appdelivery.Target) error {
	r := httpchat.ReceiptToContract(rc)
	return p.publish(ctx, byNode, proto.Envelope{Receipt: &r})
}

// PublishSignal sends one REACT_SIGNAL (v10) of conversation conv to every node's targets. The
// targets carry no pts (a signal is not in the log); members rides along for the CS's throttle. The
// frame carries the highest seq of the items (with that one's commit time) and the long-pressed messages.
func (p *Publisher) PublishSignal(ctx context.Context, conv int64, members int, items []chat.ReactSignalItem, byNode map[string][]appdelivery.Target) error {
	sig := proto.ReactSignalMsg{Type: proto.ReactSignalType, Conv: conv}
	for _, it := range items {
		if it.Seq > sig.Seq {
			sig.Seq, sig.CommitMs = it.Seq, it.CommitMs
		}
		if it.Effect != "" {
			sig.Effects = append(sig.Effects, it.Msg)
		}
	}
	return p.publish(ctx, byNode, proto.Envelope{Signal: &sig, Members: members, Trace: trace.From(ctx)})
}

// PublishUpdate sends each node's targets with their own log update (v1/3: my READ). Every target of
// one call carries the same update, at its own pts.
func (p *Publisher) PublishUpdate(ctx context.Context, byNode map[string][]appdelivery.Target) error {
	for _, ts := range byNode {
		if len(ts) > 0 {
			u := httpchat.UpdateToContract(ts[0].Update)
			return p.publish(ctx, byNode, proto.Envelope{Update: &u, Trace: trace.From(ctx)})
		}
	}
	return nil
}

func (p *Publisher) publish(ctx context.Context, byNode map[string][]appdelivery.Target, env proto.Envelope) error {
	if len(byNode) == 0 {
		return nil
	}
	var errs []error
	pipe := p.rdb.Pipeline()
	for node, targets := range byNode {
		env.Targets = make([]proto.Target, len(targets))
		for i, t := range targets {
			env.Targets[i] = proto.Target{User: t.User, Device: t.Device, Pts: t.Update.Pts, PtsCount: t.Update.PtsCount}
		}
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
