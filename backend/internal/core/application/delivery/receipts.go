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
