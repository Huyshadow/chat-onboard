// Package reaction is the react use case: apply a member's REACT batch (taps and clears) to their
// messages and serve the published react catalogue. The rules live in domain/reaction; this
// package loads the state under a lock, saves what the rules say, and starts fan-out after the
// commit.
package reaction

import "context"

// FrameStore keeps each member's react counts and the log of ops. Postgres satisfies it
// (core/adapters/postgres frames.go). (The name is from the shared-frame design it replaced.)
type FrameStore interface {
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
