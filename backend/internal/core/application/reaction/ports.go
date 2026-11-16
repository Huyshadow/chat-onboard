// Package reaction is the multi-react use case (MR-1): apply a member's react op (add taps, or
// clear all of theirs) to a message, and serve the conversation's observation events for catch-up.
// The rules live in domain/reaction (Decide); this package loads the state under a lock, saves
// what Decide says, and starts fan-out after the commit.
package reaction

import (
	"context"
	"time"

	"github.com/huydang/backend/internal/domain/reaction"
)

// FrameStore keeps each member's react counts and the observation log. Postgres satisfies it
// (core/adapters/postgres frames.go); MemoryStore is the in-memory twin the tests and the store
// contract use. (The name is from the shared-frame design it replaced.)
type FrameStore interface {
	// Apply locks the message, reads the op's ReactState (prior answer for (user, device, op id),
	// membership, message, react, the actor's count) and calls decide with it. When the decision
	// writes, the count (or the clear), the revision, the event and its outbox row commit together,
	// and the event comes back; a replay or a refusal writes nothing and returns no event. The
	// returned decision carries the event_seq (the new one, or the prior answer's).
	Apply(ctx context.Context, a reaction.Actor, op reaction.ReactOp,
		decide func(reaction.ReactState) reaction.Decision) (reaction.Decision, *reaction.Event, error)
	// EventsAfter returns up to limit events of conv with after < event_seq <= through (through 0
	// = no bound), in order, the conversation's highest event_seq, and the highest event_seq the
	// prune job has deleted (RC-30). Events start past that mark when after is below it. All three
	// come from one snapshot, so a prune running meanwhile cannot open a gap in the page.
	EventsAfter(ctx context.Context, conv, after, through int64, limit int) (events []reaction.Event, high, pruned int64, err error)
	// PruneEvents deletes, per conversation, the oldest events up to the first one that must stay:
	// one written at or after before, one whose outbox row is still there, or the newest (which
	// keeps the high-water mark). At most batch events go per call; it returns how many did. The
	// kept log has no holes, so its oldest event_seq - 1 is the pruned mark.
	PruneEvents(ctx context.Context, before time.Time, batch int) (int64, error)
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
}

// EventScheduler starts fan-out of a committed event to the conversation's member devices. Like
// chat's DeliveryScheduler it must not tie delivery to the caller's context, and it is the fast
// path only: the outbox row written with the event is what makes delivery certain.
type EventScheduler interface {
	ScheduleEvent(ctx context.Context, e reaction.Event)
}
