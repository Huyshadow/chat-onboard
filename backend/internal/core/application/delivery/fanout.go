package delivery

import (
	"context"
	"errors"
	"slices"

	"github.com/huydang/backend/internal/core/application/fanout"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/queue"
)

// Fanout delivers receipts to the devices of the users they concern.
type Fanout struct {
	rcpt Recipients
	pub  Publisher
}

// NewFanout builds receipt delivery on r and p.
func NewFanout(r Recipients, p Publisher) *Fanout { return &Fanout{rcpt: r, pub: p} }

// Pusher is the live side of the fan-out worker (fanout.Pusher): it pushes committed queue
// entries to the devices that are online, tells far-behind devices to PULL, and records heads.
type Pusher struct {
	rcpt  Recipients
	pub   Publisher
	heads Heads
}

var _ fanout.Pusher = (*Pusher)(nil)

// NewPusher builds the pusher on r, p and h.
func NewPusher(r Recipients, p Publisher, h Heads) *Pusher { return &Pusher{rcpt: r, pub: p, heads: h} }

// Push sends each online device its own entries (one message has a different action_id in every
// device's queue), one envelope per CS node.
func (p *Pusher) Push(ctx context.Context, a []fanout.Appended) error {
	sessions, lookupErr := p.rcpt.Locate(ctx, usersOf(a))
	online := map[queue.Device]string{}
	for _, s := range sessions {
		online[queue.Device{User: s.User, Device: s.Device}] = s.Node
	}
	byNode := map[string][]DevicePush{}
	for _, x := range a {
		if node, ok := online[x.Device]; ok {
			byNode[node] = append(byNode[node], DevicePush{Target: Target{User: x.Device.User, Device: x.Device.Device}, Entries: x.Entries})
		}
	}
	if len(byNode) == 0 {
		return lookupErr
	}
	return errors.Join(lookupErr, p.pub.PublishPush(ctx, byNode))
}

// SyncNeeded tells the online ones among devs to PULL.
func (p *Pusher) SyncNeeded(ctx context.Context, devs []queue.Device) error {
	users := make([]string, 0, len(devs))
	for _, d := range devs {
		users = append(users, d.User)
	}
	slices.Sort(users)
	sessions, lookupErr := p.rcpt.Locate(ctx, slices.Compact(users))
	byNode := map[string][]Target{}
	for _, s := range sessions {
		if slices.Contains(devs, queue.Device{User: s.User, Device: s.Device}) {
			byNode[s.Node] = append(byNode[s.Node], Target{User: s.User, Device: s.Device})
		}
	}
	if len(byNode) == 0 {
		return lookupErr
	}
	return errors.Join(lookupErr, p.pub.PublishSyncNeeded(ctx, byNode))
}

// Heads records what a committed page changed for every device in it, online or not: its newest
// action_id (for PONG), and each new message on its user's sidebar.
func (p *Pusher) Heads(ctx context.Context, a []fanout.Appended) error {
	heads := make(map[queue.Device]int64, len(a))
	type key struct {
		user        string
		conv, msgID int64
	}
	seen := map[key]bool{}
	var bumps []Bump
	for _, x := range a {
		for _, e := range x.Entries {
			heads[x.Device] = max(heads[x.Device], e.ActionID)
			if e.Msg == nil {
				continue
			}
			k := key{x.Device.User, e.ConvID, e.ServerID}
			if !seen[k] {
				seen[k] = true
				bumps = append(bumps, Bump{User: x.Device.User, Msg: *e.Msg})
			}
		}
	}
	return errors.Join(p.heads.SetHeads(ctx, heads), p.rcpt.Bump(ctx, bumps))
}

func usersOf(a []fanout.Appended) []string {
	users := make([]string, 0, len(a))
	for _, x := range a {
		users = append(users, x.Device.User)
	}
	slices.Sort(users)
	return slices.Compact(users)
}

// groupByNode groups sessions by the CS node that holds them.
func groupByNode(sessions []Session) map[string][]Target {
	byNode := map[string][]Target{}
	for _, s := range sessions {
		byNode[s.Node] = append(byNode[s.Node], Target{User: s.User, Device: s.Device})
	}
	return byNode
}

// DeliverReceipt pushes rc to every online device of users.
func (f *Fanout) DeliverReceipt(ctx context.Context, rc chat.ReceiptState, users []string) error {
	sessions, lookupErr := f.rcpt.Locate(ctx, users)
	byNode := groupByNode(sessions)
	if len(byNode) == 0 {
		return lookupErr
	}
	return errors.Join(lookupErr, f.pub.PublishReceipt(ctx, rc, byNode))
}
