package delivery

import (
	"context"
	"errors"

	"github.com/huydang/backend/internal/domain/chat"
)

// DeliverReceipt sends rc to every device of users (ZL-M4, decision 17). Unlike Deliver there
// is no inbox bump and no outbox: a lost receipt is repaired by the next one or by the SYNC
// snapshot. Two round trips, like Deliver.
func (f *Fanout) DeliverReceipt(ctx context.Context, rc chat.ReceiptState, users []string) error {
	sessions, lookupErr := f.rcpt.Locate(ctx, users)
	byNode := groupByNode(sessions, nil)
	if len(byNode) == 0 {
		return lookupErr
	}
	return errors.Join(lookupErr, f.pub.PublishReceipt(ctx, rc, byNode))
}

// PushUpdate sends u, an update of user's OWN log (v1/3: my READ), to every online device of
// user except exceptDevice, the one that made it (its READ_ACK carries the pts). Best-effort like
// any push: a device that misses it gets it from getDifference. Two round trips.
func (f *Fanout) PushUpdate(ctx context.Context, user, exceptDevice string, u chat.Update) error {
	sessions, lookupErr := f.rcpt.Locate(ctx, []string{user})
	byNode := map[string][]Target{}
	for _, s := range sessions {
		if s.User == user && s.Device != exceptDevice {
			byNode[s.Node] = append(byNode[s.Node], Target{User: s.User, Device: s.Device, Update: u})
		}
	}
	if len(byNode) == 0 {
		return lookupErr
	}
	return errors.Join(lookupErr, f.pub.PublishUpdate(ctx, byNode))
}
