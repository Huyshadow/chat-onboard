package delivery

import (
	"context"
	"errors"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

// Fanout delivers a committed message to every device of every member.
//
// The key move is GROUP BY CS NODE: a 200-member group whose devices sit on 3 CS nodes costs
// 3 PUBLISHes, not 200. Each CS subscribes to its own channel and writes DELIVER frames to the
// sockets it holds. Delivery is best-effort: if a device isn't reachable, it still has the
// inbox pointer and will SYNC. Nothing here can lose a message, because the message was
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
// Round trips (ZL-M6, audit P1): steps 2 and the sender's cursor go in ONE round trip
// (Recipients.BumpAndLocate), step 4 in a second. Before, it was three sequential round trips
// per member, so a 1,000-member group paid ~3,000 network waits per message; now it pays two,
// whatever the size.
//
// Errors are collected, not returned early: one broken member must not stop delivery to the
// other 199. A PUBLISH reaching a node with no subscriber is silently dropped; that's fine, the
// device will SYNC.
func (f *Fanout) Deliver(ctx context.Context, m chat.Message) error {
	members, err := f.members.Members(ctx, m.ConvID)
	if err != nil {
		return err
	}
	sessions, lookupErr := f.rcpt.BumpAndLocate(ctx, members, m)
	byNode := groupByNode(sessions, func(user, device string) bool {
		return user == m.Sender && device == m.SenderDevice
	})
	return errors.Join(lookupErr, f.publishMessage(ctx, m, byNode))
}

// DeliverEvent pushes a frame event (RF-1) to every online device of the conversation's members,
// the one that made the change included. Unlike a message's sender, that device needs it: a FRAME_ACK
// never moves a client's event cursor (the harness rule: events before it may not be applied yet),
// so its own event is how it passes that event_seq. It bumps no inbox pointer: a frame is not a new
// message. One lookup round trip, one publish round trip.
func (f *Fanout) DeliverEvent(ctx context.Context, e reaction.Event) error {
	members, err := f.members.Members(ctx, e.Conv)
	if err != nil {
		return err
	}
	sessions, lookupErr := f.rcpt.Locate(ctx, members)
	byNode := groupByNode(sessions, nil)
	if len(byNode) == 0 {
		return lookupErr
	}
	return errors.Join(lookupErr, f.pub.PublishEvent(ctx, e, byNode))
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
