// Package reaction is the react use case: apply a member's REACT batch (taps and clears) to their
// messages and serve the published react catalogue. The rules live in domain/reaction; this
// package loads the state under a lock, saves what the rules say, and starts the REACT_SIGNAL
// fan-out after the commit.
package reaction

import (
	"context"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

// FrameStore keeps the log of react ops. Postgres satisfies it (core/adapters/postgres frames.go). (The
// name is from the shared-frame design it replaced.)
type FrameStore interface {
	// Priors returns what the actor's earlier ops with these client_react_ids were answered (their
	// react_ops rows, with the row's id as Seq), keyed by id. An id never seen is absent.
	Priors(ctx context.Context, a reaction.Actor, ids []string) (map[string]reaction.Prior, error)
	// ApplyMessage decides and writes the ops of ONE message in ONE transaction: it takes no lock on
	// the message row, serialises only the actor's own ops on the message (an advisory lock), decides
	// the items in order (a seen id replays its answer and seq) and appends one react_ops row per
	// op (a clear of everything: one per emoji held), and nothing else: no counts, no revision, no
	// pts-log row, no outbox row. A failure rolls the message back.
	ApplyMessage(ctx context.Context, a reaction.Actor, conv, serverID int64, items []reaction.Item) (reaction.MsgOutcome, error)
	// Log answers GET /reacts/log for user: the rows of conv's react log after since (an react_ops id), at
	// most limit, in id order, as of one snapshot and without any row an older open transaction could still
	// be passed by (see postgres Frames.Log). Not a member is a LogStatusForbidden page; a since older
	// than the log keeps is LogStatusResync.
	Log(ctx context.Context, user string, conv, since int64, limit int) (reaction.LogPage, error)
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
	// Parts are the files of this version by part name (idle, center, ...), from reacts.parts.
	// Never nil: a react without parts has an empty map.
	Parts map[string]PartRef
}

// PartRef is one part file: the media row that holds its bytes, their sha256 and size.
type PartRef struct {
	MediaID string
	SHA256  string
	Bytes   int64
}

// ReactScheduler starts the REACT_SIGNAL fan-out of a committed batch (v10). Like chat's
// DeliveryScheduler it must not tie delivery to the caller's context. A signal is best-effort and
// has no outbox row: a device that misses it learns the change from its next log read.
type ReactScheduler interface {
	// ScheduleReactSignal tells every device of every member of conv (members is how many there are,
	// for the CS's throttle) except the device of except, which has the counts in its ACK.
	ScheduleReactSignal(ctx context.Context, conv int64, members int, except reaction.Actor, items []chat.ReactSignalItem)
}
