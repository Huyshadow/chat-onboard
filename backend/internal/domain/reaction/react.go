package reaction

import (
	"math"
	"strings"
)

// Multi-react (MR-1, Notion "Multi-react redesign", 15 Nov 2026). Every member can react to a
// message, many times: each tap adds 1 to that member's count for that react, with no limit
// (PO, 16 Nov 2026).
// Nobody can block anyone else, so there is no owner and no compare-and-set. Two rules keep the
// counts from drifting:
//
//   - Client to server, a delta with an id: REACT_ADD(op_id, +N). A resend with the same op_id gets
//     the first answer and never adds twice.
//   - Server to clients, always the absolute count: "alice heart = 7". A duplicated or replayed
//     event sets the same value again.
//
// messages.reaction_revision is +1 per accepted add or clear (not per tap). Clients compare it per
// row (the member's count of one react), never per message: see the client store.

// OpKind is what a react op asks for.
type OpKind uint8

const (
	OpAdd   OpKind = iota + 1 // add Delta taps of ReactID for the actor
	OpClear                   // remove all of the actor's reacts on the message
)

// MaxCount is the most one member's count of one react can hold: the ceiling of the int column,
// not a product limit (taps are unlimited). Taps past it are not counted, so a client spamming
// one message for weeks cannot overflow the write.
const MaxCount = math.MaxInt32

// MaxDelta bounds one op. A client sums taps made while a request is in flight; more than this in
// one request is a broken or hostile client.
const MaxDelta = 1000

// maxOpID caps an op id like chat caps client_msg_id: it is indexed, so a huge value or a NUL
// would fail inside the INSERT and come back as "retry" forever.
const maxOpID = 64

// Actor is the member's device that sent the op. Dedupe is per (user, device, op id).
type Actor struct {
	User   string
	Device string
}

// ReactOp is one react change as the client sent it. OpID is drawn by the client and reused on
// every resend of the same op: it is the idempotency key.
type ReactOp struct {
	Kind    OpKind
	OpID    string
	Conv    int64
	Seq     int64
	ReactID string // the catalogue id of the react; empty for a clear
	Delta   int64  // taps to add; 0 for a clear
	// Effect is how the taps were made: EffectTap or EffectBig. It only picks the animation the
	// message author's pill plays, so it is not part of the op's identity (see Decide).
	Effect string
}

// Effects of an add: a click, or a long press (the big play).
const (
	EffectTap = ""
	EffectBig = "big"
)

// Valid reports whether the op is well formed. Anything else is a bad request, never retried.
func (o ReactOp) Valid() bool {
	if o.OpID == "" || len(o.OpID) > maxOpID || strings.ContainsRune(o.OpID, 0) || o.Conv <= 0 || o.Seq <= 0 {
		return false
	}
	switch o.Kind {
	case OpAdd:
		return o.ReactID != "" && len(o.ReactID) <= maxOpID && o.Delta >= 1 && o.Delta <= MaxDelta &&
			(o.Effect == EffectTap || o.Effect == EffectBig)
	case OpClear:
		return o.ReactID == "" && o.Delta == 0 && o.Effect == EffectTap
	}
	return false
}

// Prior is the answer an earlier op with the same (user, device, op id) got. Only committed ops
// are remembered (APPLIED or NOOP): a refused op wrote nothing, so its resend is decided again.
type Prior struct {
	Op       ReactOp
	Code     Code
	EventSeq int64
	ReactKey string
	Count    int64
	Revision int64
}

// ReactState is everything Decide needs, read under the message row's lock.
type ReactState struct {
	Prior    *Prior
	Member   bool // the actor is an active member of the conversation
	Exists   bool // the message exists
	Recalled bool
	Revision int64
	// Count is the actor's count of the op's react on the message now (an add).
	Count int64
	// HasReacts: the actor has any react on the message (a clear).
	HasReacts bool
	// Reacts maps each published react id to its key. A retired or unknown id is not in it.
	Reacts map[string]string
}

// Code is the outcome of an op, as the client sees it.
type Code string

const (
	Applied        Code = "APPLIED"
	Noop           Code = "NOOP"
	IDReuse        Code = "ID_REUSE"
	Forbidden      Code = "FORBIDDEN"
	UnknownMessage Code = "UNKNOWN_MESSAGE"
	UnknownFrame   Code = "UNKNOWN_FRAME" // the react is not in the published catalogue
)

// Decision is what to do with an op. Write means: store Count (an add) or delete the actor's rows
// (a clear) at Revision and append the event, no-op included (a no-op still takes an event_seq, so
// the log has no holes). Replay means: answer with the prior result and write nothing.
type Decision struct {
	Code     Code
	Write    bool
	Replay   bool
	EventSeq int64
	ReactKey string
	Count    int64 // the actor's absolute count of the react after the op (0 for a clear)
	Revision int64
}

// Decide runs the server checks in order: dedupe (ID_REUSE), membership (FORBIDDEN), message
// (UNKNOWN_MESSAGE), react (UNKNOWN_FRAME), then no-op (nothing to clear, or the count at MaxCount), then apply. Dedupe comes first so
// a retry always gets its first answer, even after the sender lost access.
func Decide(s ReactState, op ReactOp) Decision {
	if p := s.Prior; p != nil {
		// Effect is left out: a row written before it was stored answers a resend the same way.
		if !sameOp(op, p.Op) {
			return Decision{Code: IDReuse}
		}
		return Decision{Code: p.Code, Replay: true, EventSeq: p.EventSeq, ReactKey: p.ReactKey, Count: p.Count, Revision: p.Revision}
	}
	if !s.Member {
		return Decision{Code: Forbidden}
	}
	if !s.Exists || s.Recalled {
		return Decision{Code: UnknownMessage}
	}
	if op.Kind == OpClear {
		if !s.HasReacts {
			return Decision{Code: Noop, Write: true, Revision: s.Revision}
		}
		return Decision{Code: Applied, Write: true, Revision: s.Revision + 1}
	}
	key, ok := s.Reacts[op.ReactID]
	if !ok {
		return Decision{Code: UnknownFrame}
	}
	accepted := min(op.Delta, max(MaxCount-s.Count, 0))
	if accepted == 0 {
		return Decision{Code: Noop, Write: true, ReactKey: key, Count: s.Count, Revision: s.Revision}
	}
	return Decision{Code: Applied, Write: true, ReactKey: key, Count: s.Count + accepted, Revision: s.Revision + 1}
}

// sameOp reports whether two ops ask for the same change, whatever their Effect.
func sameOp(a, b ReactOp) bool {
	a.Effect, b.Effect = "", ""
	return a == b
}

// Event kinds of a conversation's observation log.
const (
	EventMessageCreated   = "message_created"
	EventReactionAdded    = "reaction_added"
	EventReactionsCleared = "reactions_cleared"
)

// IsReaction reports whether kind is a react event (anything but message_created).
func IsReaction(kind string) bool { return kind == EventReactionAdded || kind == EventReactionsCleared }

// Event is one row of a conversation's observation log, in EventSeq order with no holes. A react
// event carries the actor's absolute count after the op and the message's revision; a no-op is an
// event too, and is never fanned out.
type Event struct {
	Conv        int64
	EventSeq    int64
	Kind        string
	MessageSeq  int64
	ActorUser   string
	ActorDevice string
	OpID        string
	ReactID     string
	ReactKey    string
	Count       int64
	Delta       int64
	Revision    int64
	Noop        bool
	Effect      string // EffectBig for a long press; empty otherwise
}

// EventFor is the event a committed op writes: Decide's count and revision, numbered eventSeq.
func EventFor(op ReactOp, a Actor, d Decision, eventSeq int64) Event {
	e := Event{Conv: op.Conv, EventSeq: eventSeq, Kind: EventReactionAdded, MessageSeq: op.Seq,
		ActorUser: a.User, ActorDevice: a.Device, OpID: op.OpID, ReactID: op.ReactID, ReactKey: d.ReactKey,
		Count: d.Count, Delta: op.Delta, Revision: d.Revision, Noop: d.Code == Noop, Effect: op.Effect}
	if op.Kind == OpClear {
		e.Kind, e.ReactID, e.ReactKey, e.Count = EventReactionsCleared, "", "", 0
	}
	return e
}

// PriorOf rebuilds the first answer to an op from its event row: everything an ACK replays.
func PriorOf(e Event) Prior {
	p := Prior{Op: ReactOp{Kind: OpAdd, OpID: e.OpID, Conv: e.Conv, Seq: e.MessageSeq, ReactID: e.ReactID, Delta: e.Delta, Effect: e.Effect},
		Code: Applied, EventSeq: e.EventSeq, ReactKey: e.ReactKey, Count: e.Count, Revision: e.Revision}
	if e.Kind == EventReactionsCleared {
		p.Op = ReactOp{Kind: OpClear, OpID: e.OpID, Conv: e.Conv, Seq: e.MessageSeq}
	}
	if e.Noop {
		p.Code = Noop
	}
	return p
}
