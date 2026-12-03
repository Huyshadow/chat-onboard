package reaction

import "github.com/huydang/backend/internal/domain/chat"

// OpResult is the answer to one op of a batch: ok with the seq of the row that holds it (react_ops.id; a
// replay answers the seq of its first commit), or rejected with its code and no seq.
type OpResult struct {
	ClientReactID string
	Seq           int64
	Status        Status
	Code          string
}

// MsgOutcome is what applying one message's ops committed: one OpResult per item, in item order. Signal
// is what the other devices are told: nil unless an op really changed a count (an add, or a clear that
// removed taps); its Seq carries the highest seq that changed the message's reactions and its Effect is the
// last applied add's effect (EffectTap or EffectBig). The caller adds the commit time.
type MsgOutcome struct {
	Ops    []OpResult
	Signal *chat.ReactSignalItem
}

// Rejected is an op that could not apply, with the code of the refusal.
type Rejected struct{ ClientReactID, Code string }
