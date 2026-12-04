package reaction

import "github.com/huydang/backend/internal/domain/chat"

// OpResult is the answer to one op of a batch: ok with the seq of the row that holds it (react_ops.id; a
// replay answers the seq of its first commit), or rejected with its code and no seq.
type OpResult struct {
	ClientReactID string
	Seq           int64
	Status        Status
	Code          string
	// Outcome is what the op did (one of the Outcome* values), for the react.applied line only: the wire
	// ACK does not carry it.
	Outcome string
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

// What an op did, as the react.applied line reports it (observability only; nothing on the wire).
// Not to be confused with EffectTap/EffectBig, which pick an animation.
const (
	OutcomeApplied  = "applied"  // the op wrote a log row that changed a count
	OutcomeNoop     = "noop"     // a clear with nothing to remove: OK, a row of amount 0 keeps its id
	OutcomeReplayed = "replayed" // the id was answered before (a resend): its first answer, nothing written
	OutcomeRejected = "rejected" // the op cannot apply (Code says why)
)

// OutcomeOf is what a decision does to the log, for the react.applied line. A replay of a rejected op
// is a replay, not a new rejection; a clear with nothing to remove (amount 0) is a noop.
func OutcomeOf(d Decision) string {
	switch {
	case d.Replay:
		return OutcomeReplayed
	case d.Status != StatusOK:
		return OutcomeRejected
	case d.Amount == 0:
		return OutcomeNoop
	}
	return OutcomeApplied
}
