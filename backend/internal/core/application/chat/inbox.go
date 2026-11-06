package chat

import (
	"context"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/identity"
)

// inboxLimit is how many conversations the sidebar shows.
const inboxLimit = 50

// InboxService serves SYNC_CONVERSATIONS: the sidebar, the first thing a cold-starting desktop
// asks for (artifact §5 "Cold start").
type InboxService struct{ inbox InboxReader }

// NewInboxService builds the use case.
func NewInboxService(r InboxReader) *InboxService { return &InboxService{inbox: r} }

// List returns the caller's most recent conversations with unread counts.
func (s *InboxService) List(ctx context.Context, caller identity.Caller) ([]chat.InboxItem, error) {
	return s.inbox.List(ctx, caller.User, inboxLimit)
}
