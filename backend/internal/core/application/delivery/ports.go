// Package delivery is the core's live delivery: it pushes what the fan-out worker appended to the
// device queues, SYNC_NEEDED to devices far behind, and receipts, to every device that is online,
// grouped by CS node. It also owns the background bulkhead receipt jobs run in.
//
// Nothing here knows Redis or Postgres. The Redis adapters implement the ports in this file; each
// port method is one round trip.
package delivery

import (
	"context"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/queue"
)

// Session is one connected device of a user and the CS node holding its socket.
type Session struct{ User, Device, Node string }

// Target is one device a CS node should write a frame to.
type Target struct{ User, Device string }

// DevicePush is one device's new queue entries, in action_id order.
type DevicePush struct {
	Target
	Entries []queue.Entry
}

// Bump is one user's sidebar news: a message in one of their conversations.
type Bump struct {
	User string
	Msg  chat.Message
}

// Recipients is the user-keyed state delivery touches. Bump moves each user's inbox pointer for
// the message (and the sender's read cursor: you have read your own message) in one round trip;
// Locate looks up every user's sessions in one round trip. Both return the joined errors of the
// commands that failed: one broken member must not stop delivery to the other 199.
type Recipients interface {
	Bump(ctx context.Context, b []Bump) error
	Locate(ctx context.Context, users []string) ([]Session, error)
}

// Publisher sends one envelope per CS node, all of them in one round trip. A node with no
// subscriber silently drops it; that is fine, the device finds the entries by VERIFY or PULL.
type Publisher interface {
	PublishReceipt(ctx context.Context, rc chat.ReceiptState, byNode map[string][]Target) error
	PublishPush(ctx context.Context, byNode map[string][]DevicePush) error
	PublishSyncNeeded(ctx context.Context, byNode map[string][]Target) error
}

// Heads records each device's newest action_id where the CS reads it for PONG (no DB read per
// PING). Only ever moves up.
type Heads interface {
	SetHeads(ctx context.Context, heads map[queue.Device]int64) error
}

// Tracing carries a request's traceparent across the detach from the request's context.
type Tracing interface {
	From(ctx context.Context) string
	With(ctx context.Context, traceparent string) context.Context
	ID(traceparent string) string
}
