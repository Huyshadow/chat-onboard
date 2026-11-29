// Package reaction is the react use case: apply a member's REACT batch (taps and clears) to their
// messages and serve the published react catalogue. The rules live in domain/reaction; this
// package loads the state under a lock, saves what the rules say, and starts fan-out after the
// commit.
package reaction

import (
	"context"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

// FrameStore keeps each member's react counts and the log of ops. Postgres satisfies it
// (core/adapters/postgres frames.go). (The name is from the shared-frame design it replaced.)
type FrameStore interface {
	// ApplyBatch decides and writes a REACT batch in ONE transaction: it locks the batch's messages
	// (by server_id), decides every item in order, writes the counts, the revisions, one react_ops
	// row per item and one outbox row per applied item, and last one `react` update per applied
	// item per member. A failure rolls everything back. The results are in the batch's order.
	ApplyBatch(ctx context.Context, a reaction.Actor, conv int64, items []reaction.Item) ([]reaction.ItemResult, error)
	// AppendReactReads writes my REACT_READ (v1/5) in ONE transaction: one `react_read` update in
	// user's OWN log per item, at server_id and rev, and nothing else. An item on a conversation user
	// is not an active member of, or on a message that does not exist, writes nothing and is
	// answered with the zero pts. The results are in the items' order.
	AppendReactReads(ctx context.Context, user string, items []reaction.ReadItem) ([]reaction.ReadResult, error)
	// IsMember: is user an active member of conv?
	IsMember(ctx context.Context, conv int64, user string) (bool, error)
	// Reacts returns the published catalogue, ordered by react id: what a client may put on a message.
	Reacts(ctx context.Context) ([]React, error)
}

// React is one published version of a react, as a client caches it to draw reacts. Paths are
// relative to the client's asset root; AnimationPath is "" for a react with no animation.
type React struct {
	ID            string
	Key           string
	Renderer      string
	StaticPath    string
	AnimationPath string
	SHA256        string
	// v1/5 catalogue fields (spec §6.5, ERD reacts): OwnerID "" = builtin; Name is the picker
	// label; Rev is the asset version (+1 on replace); Deleted = no published version left (the
	// owner deleted it); Change is the catalogue cursor value of the row (GET /reacts?since_rev=).
	OwnerID string
	Name    string
	Rev     int
	Deleted bool
	Change  int64
}

// ReactScheduler starts fan-out of the react updates a committed batch wrote, to every device of
// every member. Like chat's DeliveryScheduler it must not tie delivery to the caller's context,
// and it is the fast path only: the outbox rows written with the batch make delivery certain.
type ReactScheduler interface {
	ScheduleReact(ctx context.Context, rs ...chat.ReactPush)
}

// UpdatePusher pushes an update of user's own log to user's devices except exceptDevice (v1/5: my
// REACT_READ reaches my other devices). Best-effort; the delivery Fanout implements it.
type UpdatePusher interface {
	PushUpdate(ctx context.Context, user, exceptDevice string, u chat.Update) error
}

// Runner runs a job on a context detached from the request, inside a bulkhead. It returns false,
// without running the job, when the bulkhead is full or the process is shutting down (the delivery
// Scheduler's receipt bulkhead: a react_read push is as best-effort as a receipt).
type Runner interface {
	Run(job func(ctx context.Context)) bool
}
