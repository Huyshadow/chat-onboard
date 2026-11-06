// Package fanout delivers a committed message to every device of every member (artifact §2
// node "Fan-out worker", edges ⑩ ⑪ ⑫).
//
// The key move is GROUP BY CS NODE: a 200-member group whose devices sit on 3 CS nodes costs
// 3 PUBLISHes, not 200. Each CS subscribes to its own channel "cs:<node>" and writes DELIVER
// frames to the sockets it holds. Delivery is best-effort: if a device isn't reachable, it
// still has the inbox pointer and will SYNC. Nothing here can lose a message, because the
// message was durable before we started.
package fanout

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/inbox"
	"github.com/huydang/backend/internal/platform/observability/trace"
	"github.com/huydang/backend/internal/registry"
	"github.com/redis/go-redis/v9"
)

// Target, Envelope and Channel are the core → CS contract; they live in proto since ZL-M6.
type (
	Target   = proto.Target
	Envelope = proto.Envelope
)

// ChannelFor names a CS node's pub/sub channel for a client on rdb's DB (see proto.ChannelIn).
func ChannelFor(rdb *redis.Client, node string) string {
	return proto.ChannelIn(rdb.Options().DB, node)
}

// MemberLister answers "who is in this conversation?". *store.Store and the membership cache
// (*members.Cache, ZL-M6) both implement it.
type MemberLister interface {
	Members(ctx context.Context, convID int64) ([]string, error)
}

// Fanout has everything needed to find recipients and reach them.
type Fanout struct {
	store MemberLister
	reg   *registry.Registry
	inbox *inbox.Inbox
	rdb   *redis.Client
}

// New wires a Fanout from shared dependencies.
func New(st MemberLister, reg *registry.Registry, ib *inbox.Inbox, rdb *redis.Client) *Fanout {
	return &Fanout{store: st, reg: reg, inbox: ib, rdb: rdb}
}

// Deliver runs the whole fan-out for one committed message:
//
//  1. members of the conversation (edge: Group service in the artifact)
//  2. for each member: bump their inbox pointer (⑫), and look up their devices (⑩)
//  3. skip the device that sent it (it already has the message from its own ACK), but DO
//     deliver to the sender's other devices: that's how your laptop shows what you sent from
//     your phone (multi-device, artifact §5)
//  4. one PUBLISH per CS node (⑪)
//
// The sender's read cursor moves to this seq: you have obviously read your own message, and
// without this your own sends would count as unread on your other devices.
//
// Round trips (ZL-M6, audit P1): steps 2 and the sender's cursor go in ONE Redis pipeline, step 4
// in a second. Before, it was three sequential round trips per member, so a 1,000-member group
// paid ~3,000 network waits per message; now it pays two, whatever the size.
//
// Errors are collected, not returned early: one broken member must not stop delivery to the
// other 199. A Redis PUBLISH reaching a node with no subscriber is silently dropped; that's
// fine, the device will SYNC.
func (f *Fanout) Deliver(ctx context.Context, msg proto.Message) error {
	members, err := f.store.Members(ctx, msg.ConvID)
	if err != nil {
		return err
	}
	pipe := f.rdb.Pipeline()
	for _, user := range members {
		f.inbox.QueueBump(ctx, pipe, user, msg.ConvID, msg.Seq, msg.TS)
	}
	f.inbox.QueueMarkRead(ctx, pipe, msg.Sender, msg.ConvID, msg.Seq)
	byNode, errs := f.targetsByNode(ctx, pipe, members, func(user, device string) bool {
		return user == msg.Sender && device == msg.SenderDevice
	})
	errs = append(errs, f.publish(ctx, byNode, Envelope{Msg: msg, Trace: trace.From(ctx)})...)
	return errors.Join(errs...)
}

// targetsByNode queues a registry lookup for every user on pipe, runs the pipeline, and groups
// the devices found by the CS node holding them, leaving out any device skip says so (D5 of the
// audit: Deliver and DeliverReceipt had their own copies of this loop). The returned errors are
// every queued command's error, not just the first: a failed bump for one member is reported,
// but the lookups that worked still deliver.
func (f *Fanout) targetsByNode(ctx context.Context, pipe redis.Pipeliner, users []string, skip func(user, device string) bool) (map[string][]Target, []error) {
	lookups := make([]*redis.MapStringStringCmd, len(users))
	for n, user := range users {
		lookups[n] = f.reg.QueueLookup(ctx, pipe, user)
	}
	cmds, _ := pipe.Exec(ctx)
	var errs []error
	for _, c := range cmds {
		if err := c.Err(); err != nil && !errors.Is(err, redis.Nil) {
			errs = append(errs, err)
		}
	}
	byNode := map[string][]Target{}
	for n, user := range users {
		sessions, err := registry.Sessions(lookups[n])
		if err != nil {
			continue // already in errs
		}
		for _, s := range sessions {
			if skip == nil || !skip(user, s.Device) {
				byNode[s.Node] = append(byNode[s.Node], Target{User: user, Device: s.Device})
			}
		}
	}
	return byNode, errs
}

// publish sends env to each CS node with that node's targets: the "one PUBLISH per node"
// half of edge ⑪, shared by messages and receipts. All PUBLISHes go in one pipeline.
func (f *Fanout) publish(ctx context.Context, byNode map[string][]Target, env Envelope) []error {
	if len(byNode) == 0 {
		return nil
	}
	var errs []error
	pipe := f.rdb.Pipeline()
	for node, targets := range byNode {
		env.Targets = targets
		payload, err := json.Marshal(env)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		pipe.Publish(ctx, ChannelFor(f.rdb, node), payload)
	}
	cmds, _ := pipe.Exec(ctx)
	for _, c := range cmds {
		if err := c.Err(); err != nil {
			errs = append(errs, err)
		}
	}
	return errs
}

// DeliverReceipt sends rc to every device of users (ZL-M4, decision 17). Unlike Deliver there
// is no inbox bump and no outbox: a lost receipt is repaired by the next one or by the SYNC
// snapshot. Two round trips, like Deliver.
func (f *Fanout) DeliverReceipt(ctx context.Context, rc proto.ReceiptMsg, users []string) error {
	byNode, errs := f.targetsByNode(ctx, f.rdb.Pipeline(), users, nil)
	errs = append(errs, f.publish(ctx, byNode, Envelope{Receipt: &rc})...)
	return errors.Join(errs...)
}
