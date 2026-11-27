// Package delivery is the core's direct-delivery use case: after a message is committed, tell
// every member's inbox about it and push it to every device that is online, grouped by CS node.
// It also owns the two safety nets under that fast path: the background bulkhead that runs it
// after the ACK, and the outbox sweeper that delivers whatever the fast path never reached.
//
// Nothing here knows Redis or Postgres. The Redis and Postgres adapters implement the ports in
// this file; each port method is one round trip, so the cost of a fan-out is visible here: two
// for a message (bump and look up, then publish), two for a receipt.
package delivery

import (
	"context"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

// Session is one connected device of a user and the CS node holding its socket.
type Session struct{ User, Device, Node string }

// Target is one device a CS node should write a frame to. For a message, Update is the message as
// an entry of THAT user's log (spec §6.1: each member has their own pts), which the CS pushes in a
// MSG_BATCH. It is zero for a receipt or a react event.
type Target struct {
	User, Device string
	Update       chat.Update
}

// Members answers "who is in this conversation?". The membership cache implements it.
type Members interface {
	Members(ctx context.Context, conv int64) ([]string, error)
}

// Recipients is the user-keyed state fan-out touches: the sender's read cursor and the session
// registry. (Per-user inbox pointers were dropped in v1/1, review M3: nothing read them.)
//
// BumpAndLocate does both in ONE round trip: it moves the sender's read cursor to m.Seq (you
// have read your own message; without this your sends count as unread on your other devices)
// and looks up every user's sessions. Splitting it would add a round trip, which is the audit
// P1 regression this shape exists to prevent.
//
// Both methods return what they found AND the joined errors of the commands that failed: one
// broken member must not stop delivery to the other 199, so a caller delivers to the sessions
// it got and reports the error afterwards.
type Recipients interface {
	BumpAndLocate(ctx context.Context, users []string, m chat.Message) ([]Session, error)
	Locate(ctx context.Context, users []string) ([]Session, error)
}

// Publisher sends one envelope per CS node, all of them in one round trip. A node with no
// subscriber silently drops it; that is fine, the device will SYNC.
type Publisher interface {
	PublishMessage(ctx context.Context, m chat.Message, byNode map[string][]Target) error
	PublishReceipt(ctx context.Context, rc chat.ReceiptState, byNode map[string][]Target) error
	PublishEvent(ctx context.Context, e reaction.Event, byNode map[string][]Target) error // RF-1, v4 sockets
	PublishUpdate(ctx context.Context, byNode map[string][]Target) error                  // v1/3: each target's own log update (my READ)
}

// OutboxCompletion deletes the outbox row of a message whose fast-path delivery succeeded. The
// row is keyed by the message's event (ZL-M9), so it is named by eventSeq, not by the message seq.
type OutboxCompletion interface {
	DoneOutbox(ctx context.Context, convID, eventSeq int64) error
}

// StaleOutbox is the sweeper's unit of work: lock up to limit outbox rows older than olderThan,
// call fn for each, delete the ones that succeeded and back off the ones that failed.
//
// An outbox row is keyed by an event (ZL-M9): a message's message_created, or (RF-1) a frame
// change, which is delivered as that event and never as the message it is about.
type StaleOutbox interface {
	ClaimOutbox(ctx context.Context, olderThan time.Duration, limit int, fn func(Outboxed) error) (int, error)
}

// Outboxed is one claimed outbox row: Event is set for a frame event, otherwise Msg is the
// message whose creation the row stands for.
type Outboxed struct {
	Msg   chat.Message
	Event *reaction.Event
}

// Tracing carries a request's traceparent across the detach from the request's context.
type Tracing interface {
	From(ctx context.Context) string
	With(ctx context.Context, traceparent string) context.Context
	ID(traceparent string) string
}

// SchedulerMetrics counts the fast path's background work under the names dashboards know.
type SchedulerMetrics interface {
	FanoutStarted()
	FanoutFinished(took time.Duration)
	Spilled() // the bulkhead was full and the message was left to the sweeper
}
