package chat

import (
	"context"
	"errors"
	"slices"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/identity"
	"github.com/huydang/backend/internal/domain/queue"
)

// DeviceRegistry registers a device at HELLO and returns its newest action_id.
type DeviceRegistry interface {
	RegisterDevice(ctx context.Context, user, device string) (int64, error)
}

// SyncDeps are the collaborators of the v2 read use cases.
type SyncDeps struct {
	Members Membership
	Queue   Queue
	History HistoryReader
	Inbox   InboxReader
	Stored  ReceiptSnapshots // optional (ZL-M9 RC-15): the durable receipts, when Redis has none
	Devices DeviceRegistry
}

// SyncService serves what a device reads (diagram "Send/sync/receipts v2"): its own queue by PULL
// and VERIFY, and a conversation's history by SYNC_BATCH. Reads need no owner: any core serves
// any device.
type SyncService struct{ d SyncDeps }

// NewSyncService builds the use cases.
func NewSyncService(d SyncDeps) *SyncService { return &SyncService{d: d} }

// Pull returns the page of the caller's own queue after from (its ack point), at most MaxPullPage
// entries. ErrEvicted asks the device to refill from history.
func (s *SyncService) Pull(ctx context.Context, caller identity.Caller, from int64, limit int) (PullPage, error) {
	if from < 0 {
		return PullPage{}, ErrBadRequest
	}
	if limit <= 0 || limit > MaxPullPage {
		limit = MaxPullPage
	}
	page, err := s.d.Queue.Pull(ctx, device(caller), from, limit)
	if err != nil && !errors.Is(err, ErrEvicted) {
		return PullPage{}, ErrRetry
	}
	return page, err
}

// Verify returns the caller's entries in rs (VERIFY → PUSH_MISS): the holes it found between its
// ack point and the highest id it saw. At most MaxVerifyIDs ids, ranges well formed.
func (s *SyncService) Verify(ctx context.Context, caller identity.Caller, rs []queue.Range) ([]queue.Entry, error) {
	if len(rs) == 0 || RangeSize(rs) > MaxVerifyIDs {
		return nil, ErrBadRequest
	}
	for _, r := range rs {
		if r.From <= 0 || r.To < r.From {
			return nil, ErrBadRequest
		}
	}
	es, err := s.d.Queue.Entries(ctx, device(caller), rs)
	if err != nil {
		return nil, ErrRetry
	}
	return es, nil
}

// History returns a page of conv below before (0 = newest), newest first, for a member
// (SYNC_BATCH): older messages and the refill after EVICTED. Not part of the queue.
func (s *SyncService) History(ctx context.Context, caller identity.Caller, conv, before int64, limit int) ([]chat.Message, bool, error) {
	if err := authorize(ctx, s.d.Members, conv, caller.User); err != nil {
		return nil, false, err
	}
	if limit <= 0 || limit > MaxPullPage {
		limit = MaxPullPage
	}
	return s.d.History.History(ctx, conv, before, limit)
}

// Receipts returns the other members' cursors in conv (the caller was authorized by History in
// the same request): Redis first, the durable copy when Redis knows nothing (flushed or replaced).
func (s *SyncService) Receipts(ctx context.Context, caller identity.Caller, conv int64) ([]chat.ReceiptState, error) {
	rcpts, err := s.d.Inbox.Receipts(ctx, conv)
	if err != nil {
		return nil, err
	}
	if len(rcpts) == 0 && s.d.Stored != nil {
		if pg, perr := s.d.Stored.Receipts(ctx, conv); perr == nil {
			rcpts = pg
		}
	}
	return slices.DeleteFunc(slices.Clone(rcpts), func(rc chat.ReceiptState) bool { return rc.User == caller.User }), nil
}

// Register makes the calling device a fan-out target with a queue (HELLO) and returns its newest
// action_id. A revoked device or disabled user is ErrForbidden.
func (s *SyncService) Register(ctx context.Context, caller identity.Caller) (int64, error) {
	head, err := s.d.Devices.RegisterDevice(ctx, caller.User, caller.Device)
	switch {
	case errors.Is(err, chat.ErrDeviceRevoked), errors.Is(err, chat.ErrUserDisabled):
		return 0, ErrForbidden
	case err != nil:
		return 0, ErrRetry
	}
	return head, nil
}

func device(c identity.Caller) queue.Device { return queue.Device{User: c.User, Device: c.Device} }
