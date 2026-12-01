// Package reaction is the react use case: apply a member's REACT batch (taps and clears) to their
// messages and serve the published react catalogue. The rules live in domain/reaction; this
// package loads the state under a lock, saves what the rules say, and starts the REACT_SIGNAL
// fan-out after the commit.
package reaction

import (
	"context"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

// FrameStore keeps each member's react counts and the log of ops. Postgres satisfies it
// (core/adapters/postgres frames.go). (The name is from the shared-frame design it replaced.)
type FrameStore interface {
	// Priors returns what the actor's earlier ops with these client_react_ids were answered (their
	// react_ops rows), keyed by id. An id never seen is absent.
	Priors(ctx context.Context, a reaction.Actor, ids []string) (map[string]reaction.Prior, error)
	// ApplyMessage decides and writes the ops of ONE message in ONE transaction: it locks the message
	// row FOR UPDATE, decides the items in order (a seen id replays its answer), writes the counts, one
	// react_ops row per decided op and the message's new reaction_revision (+1 per real change), and
	// nothing else: no pts-log row, no outbox row. A failure rolls the message back.
	ApplyMessage(ctx context.Context, a reaction.Actor, conv, serverID int64, items []reaction.Item) (reaction.MsgOutcome, error)
	// MsgStates returns the current state (rev, counts, mine) of conv's messages ids for user, in one
	// read. A message user cannot see (user not an active member, no such message, recalled) is left out.
	MsgStates(ctx context.Context, user string, conv int64, ids []int64) ([]reaction.MsgState, error)
	// Pull answers POST /reacts/pull for user, all chats in one read-only transaction (see postgres
	// Frames.Pull). now is the server time of the call (synced_at); it bounds how old a delta may be.
	Pull(ctx context.Context, user string, now time.Time, req reaction.PullRequest) ([]reaction.PulledChat, error)
	// IsMember: is user an active member of conv?
	IsMember(ctx context.Context, conv int64, user string) (bool, error)
	// MemberCount is how many active members conv has (the CS throttles a big group's signals).
	MemberCount(ctx context.Context, conv int64) (int, error)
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

// ReactScheduler starts the REACT_SIGNAL fan-out of a committed batch (v10). Like chat's
// DeliveryScheduler it must not tie delivery to the caller's context. A signal is best-effort and
// has no outbox row: a device that misses it learns the change from its next pull.
type ReactScheduler interface {
	// ScheduleReactSignal tells every device of every member of conv (members is how many there are,
	// for the CS's throttle) except the device of except, which has the counts in its ACK.
	ScheduleReactSignal(ctx context.Context, conv int64, members int, except reaction.Actor, items []chat.ReactSignalItem)
}
