package delivery

import (
	"context"
	"errors"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

// DeliverReactSignal sends a REACT_SIGNAL (v10) to every online device of every member of conv except
// the device that sent the batch (its ACK carries the counts); that member's OTHER devices are
// targets. members is the conversation's member count, which the CS throttle needs. Best-effort and
// not stored: no outbox row, no pts, no read cursor. Two round trips: one lookup, one publish.
func (f *Fanout) DeliverReactSignal(ctx context.Context, conv int64, members int, except reaction.Actor, items []chat.ReactSignalItem) error {
	if len(items) == 0 {
		return nil
	}
	users, err := f.members.Members(ctx, conv)
	if err != nil {
		return err
	}
	sessions, lookupErr := f.rcpt.Locate(ctx, users)
	byNode := groupByNode(sessions, func(user, device string) bool { return user == except.User && device == except.Device })
	if len(byNode) == 0 {
		return lookupErr
	}
	return errors.Join(lookupErr, f.pub.PublishSignal(ctx, conv, members, items, byNode))
}
