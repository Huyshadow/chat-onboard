package chat

import (
	"context"
	"slices"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/identity"
)

// SyncDeps are the collaborators of the primary-only SYNC use case.
type SyncDeps struct {
	Members  Membership
	Primary  MessageReader
	Inbox    InboxReader
	Stored   ReceiptSnapshots // optional (ZL-M9 RC-15): the durable receipts, when Redis has none
	PageSize int
}

// SyncService serves SYNC_MESSAGES. Reads go straight to the Log; no partition owner is needed.
// A recall rewrites an old row, but a reader sees it either before or after the recall's
// transaction, both valid states, so any core may serve SYNC.
type SyncService struct{ d SyncDeps }

// NewSyncService builds the use case.
func NewSyncService(d SyncDeps) *SyncService { return &SyncService{d: d} }

// Range returns one SYNC page of conv after from, for a caller who must be a member. The error is
// ErrForbidden for a non-member and ErrRetry when membership could not be checked; a read error
// comes back as it is.
func (s *SyncService) Range(ctx context.Context, caller identity.Caller, conv, from int64) ([]chat.Message, error) {
	if err := authorize(ctx, s.d.Members, conv, caller.User); err != nil {
		return nil, err
	}
	return s.d.Primary.Range(ctx, conv, from, s.d.PageSize)
}

// Receipts returns the snapshot of the other members' cursors for the SYNC page that catches the
// client up (decision 19), without the caller's own. The caller was already authorized by Range
// in the same request.
func (s *SyncService) Receipts(ctx context.Context, caller identity.Caller, conv int64) ([]chat.ReceiptState, error) {
	rcpts, err := s.d.Inbox.Receipts(ctx, conv)
	if err != nil {
		return nil, err
	}
	if len(rcpts) == 0 && s.d.Stored != nil {
		// Redis answered but knows nothing: it was flushed or replaced. The flusher kept a copy in
		// Postgres; a failure there costs the snapshot, like a Redis error does.
		if pg, perr := s.d.Stored.Receipts(ctx, conv); perr == nil {
			rcpts = pg
		}
	}
	return slices.DeleteFunc(rcpts, func(rc chat.ReceiptState) bool { return rc.User == caller.User }), nil
}

// authorize is the membership check every conversation-scoped use case starts with.
func authorize(ctx context.Context, m Membership, conv int64, user string) error {
	ok, err := m.IsMember(ctx, conv, user)
	if err != nil {
		return ErrRetry
	}
	if !ok {
		return ErrForbidden
	}
	return nil
}
