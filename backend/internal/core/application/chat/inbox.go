package chat

import (
	"context"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/identity"
)

// inboxLimit is how many conversations the sidebar shows.
const inboxLimit = 50

// UnreadCounter counts, per sidebar item, the other members' messages after its ReadID (capped).
type UnreadCounter interface {
	UnreadCounts(ctx context.Context, user string, items []chat.InboxItem) ([]int64, error)
}

// InboxService serves SYNC_CONVERSATIONS: the sidebar, the first thing a cold-starting desktop
// asks for (artifact §5 "Cold start").
type InboxService struct {
	inbox  InboxReader
	unread UnreadCounter
}

// NewInboxService builds the use case.
func NewInboxService(r InboxReader, u UnreadCounter) *InboxService {
	return &InboxService{inbox: r, unread: u}
}

// List returns the caller's most recent conversations with unread counts. The sidebar order and
// cursors come from Redis; unread is counted in the Log (v2: server_ids are sparse, so last - read
// is no count).
func (s *InboxService) List(ctx context.Context, caller identity.Caller) ([]chat.InboxItem, error) {
	items, err := s.inbox.List(ctx, caller.User, inboxLimit)
	if err != nil || len(items) == 0 {
		return items, err
	}
	n, err := s.unread.UnreadCounts(ctx, caller.User, items)
	if err != nil {
		return nil, err
	}
	for i := range items {
		items[i].Unread = n[i]
	}
	return items, nil
}
