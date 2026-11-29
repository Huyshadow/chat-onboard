package delivery

import (
	"context"
	"errors"
	"sort"

	"github.com/huydang/backend/internal/domain/chat"
)

// Fanout delivers a committed message to every device of every member.
//
// The key move is GROUP BY CS NODE: a 200-member group whose devices sit on 3 CS nodes costs
// 3 PUBLISHes, not 200. Each CS subscribes to its own channel and pushes MSG_BATCH frames to the
// sockets it holds. Delivery is best-effort: if a device isn't reachable, the update is still in
// its user's log and the device gets it from getDifference. Nothing here can lose a message, because the message was
// durable before we started.
type Fanout struct {
	members Members
	rcpt    Recipients
	pub     Publisher
}

// NewFanout wires a Fanout from its ports.
func NewFanout(m Members, r Recipients, p Publisher) *Fanout {
	return &Fanout{members: m, rcpt: r, pub: p}
}

// Deliver runs the whole fan-out for one committed message:
//
//  1. the users whose log holds it: m.Pts, written in the commit's own transaction (spec §6.1).
//     That is exactly who was a member at commit time; the membership cache is only the fallback
//     for a message without pts (its log rows were pruned)
//  2. for each user: bump their inbox pointer (⑫), and look up their devices (⑩)
//  3. skip the device that sent it (its ACK carries its pts), but DO deliver to the sender's other
//     devices: that's how your laptop shows what you sent from your phone (multi-device, §5)
//  4. one PUBLISH per CS node (⑪), each target carrying its own user's update (pts, pts_count)
//
// A user with no entry for m in their log gets no push: there is no pts to put it at.
//
// The sender's read cursor moves to this seq: you have obviously read your own message, and
// without this your own sends would count as unread on your other devices.
//
// Round trips (ZL-M6, audit P1): steps 2 and the sender's cursor go in ONE round trip
// (Recipients.BumpAndLocate), step 4 in a second, whatever the group size.
//
// Errors are collected, not returned early: one broken member must not stop delivery to the
// others. A PUBLISH reaching a node with no subscriber is silently dropped; that's fine, the
// device calls getDifference when it comes back.
func (f *Fanout) Deliver(ctx context.Context, m chat.Message) error {
	users := make([]string, 0, len(m.Pts))
	for u := range m.Pts {
		users = append(users, u)
	}
	sort.Strings(users)
	if len(users) == 0 {
		var err error
		if users, err = f.members.Members(ctx, m.ConvID); err != nil {
			return err
		}
	}
	sessions, lookupErr := f.rcpt.BumpAndLocate(ctx, users, m)
	byNode := map[string][]Target{}
	for _, s := range sessions {
		if s.User == m.Sender && s.Device == m.SenderDevice {
			continue
		}
		u, ok := chat.UpdateFor(m, s.User)
		if !ok {
			continue
		}
		byNode[s.Node] = append(byNode[s.Node], Target{User: s.User, Device: s.Device, Update: u})
	}
	return errors.Join(lookupErr, f.publishMessage(ctx, m, byNode))
}

// DeliverReact pushes one react update (v1/4) to every online device of every member in r.Pts,
// the tapping device included (R5: its own copy is how it saves the set and drops its +1 overlay).
// Each target carries its own user's pts, pts_count 1. A member with no pts (rows pruned) gets no
// push: there is no pts to put it at. It bumps no read cursor: a react is not a new message. Two
// round trips: one lookup, one publish.
func (f *Fanout) DeliverReact(ctx context.Context, r chat.ReactPush) error {
	users := make([]string, 0, len(r.Pts))
	for u := range r.Pts {
		users = append(users, u)
	}
	sort.Strings(users)
	sessions, lookupErr := f.rcpt.Locate(ctx, users)
	byNode := map[string][]Target{}
	for _, s := range sessions {
		p, ok := r.Pts[s.User]
		if !ok {
			continue
		}
		u := chat.Update{Pts: p.Pts, PtsCount: max(p.PtsCount, 1), Kind: chat.UpdateReact, ConvID: r.ConvID,
			ServerID: r.React.ServerID, Rev: r.React.Rev, React: &r.React}
		byNode[s.Node] = append(byNode[s.Node], Target{User: s.User, Device: s.Device, Update: u})
	}
	if len(byNode) == 0 {
		return lookupErr
	}
	return errors.Join(lookupErr, f.pub.PublishUpdate(ctx, byNode))
}

func (f *Fanout) publishMessage(ctx context.Context, m chat.Message, byNode map[string][]Target) error {
	if len(byNode) == 0 {
		return nil
	}
	return f.pub.PublishMessage(ctx, m, byNode)
}

// groupByNode groups the devices found by the CS node holding them, leaving out any device skip
// says so (D5 of the audit: Deliver and DeliverReceipt had their own copies of this loop).
func groupByNode(sessions []Session, skip func(user, device string) bool) map[string][]Target {
	byNode := map[string][]Target{}
	for _, s := range sessions {
		if skip == nil || !skip(s.User, s.Device) {
			byNode[s.Node] = append(byNode[s.Node], Target{User: s.User, Device: s.Device})
		}
	}
	return byNode
}
