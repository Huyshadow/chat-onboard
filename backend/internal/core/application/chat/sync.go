package chat

import "context"

// The per-conversation SYNC and INBOX use cases are gone (v5): a client catches up with
// getDifference over its pts log (difference.go). authorize stays, the membership check every
// conversation-scoped use case starts with.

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
