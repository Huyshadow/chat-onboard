package reaction

import "github.com/huydang/backend/internal/domain/chat"

// ItemResult is the answer to one item of a REACT batch, in the batch's order. For an ok item Rev
// is the message's reaction_revision after the tap (the ORIGINAL rev for a replayed id) and Pts is
// every member's pts for the `react` update at that rev (the actor's is what the ACK carries); Set
// is the message's full reaction set at that rev, which the push carries. A replayed item has no
// Set (nothing is pushed again). A rejected item has a Code and no Rev.
type ItemResult struct {
	ClientReactID string
	Item          Item
	Status        Status
	Code          string
	Rev           int64
	Count         int64
	Replay        bool
	Pts           map[string]chat.UserPts
	Set           []chat.Reaction
}
