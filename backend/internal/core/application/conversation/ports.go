package conversation

import "context"

// MemberStore lists who is in a conversation. The Postgres adapter satisfies it.
type MemberStore interface {
	Members(ctx context.Context, conv int64) ([]string, error)
}

// MemberEvents announces membership changes. Listen blocks, calling onReady each time the
// subscription is active and onChange with the conversation id of every committed change, until
// ctx ends (returns nil) or the subscription fails (returns the error, so the caller reconnects).
// The Postgres adapter satisfies it with LISTEN on the "members" channel.
type MemberEvents interface {
	Listen(ctx context.Context, onReady func(), onChange func(conv int64)) error
}
