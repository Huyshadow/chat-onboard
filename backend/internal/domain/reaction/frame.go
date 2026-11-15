package reaction

import "strings"

// Reaction Framing (RF-1, docs/superpowers/specs/2026-11-14-reaction-framing-migration-design.md).
// One shared frame per message: a member picks a react and everyone in the chat sees the same one.
// The frame has a revision, 0 = never framed and +1 on every real change, which every op names as
// its base_revision: the server applies it only on that revision (compare-and-set), so two members
// clicking at once end on one frame instead of two clients showing different ones.
//
// Owner rule (decided 13 Nov 2026): only the member who set the frame may replace or remove it. An
// empty frame is open to any active member, and so is a frame whose owner left the chat.

// OpKind is what a frame op asks for.
type OpKind uint8

const (
	OpSelect OpKind = iota + 1 // put ReactID on the message, replacing what is there
	OpRemove                   // take the frame off
)

// maxOpID caps an op id like chat caps client_msg_id: it is indexed, so a huge value or a NUL
// would fail inside the INSERT and come back as "retry" forever.
const maxOpID = 64

// Actor is the member's device that sent the op. Dedupe is per (user, device, op id).
type Actor struct {
	User   string
	Device string
}

// FrameOp is one frame change as the client sent it. OpID is drawn by the client and reused on
// every resend of the same op: it is the idempotency key.
type FrameOp struct {
	Kind         OpKind
	OpID         string
	Conv         int64
	Seq          int64
	ReactID      string // the catalogue id of the react; empty for a remove
	BaseRevision int64  // the revision the client saw when it made the op
}

// Valid reports whether the op is well formed. Anything else is a bad request, never retried.
func (o FrameOp) Valid() bool {
	if o.OpID == "" || len(o.OpID) > maxOpID || strings.ContainsRune(o.OpID, 0) ||
		o.Conv <= 0 || o.Seq <= 0 || o.BaseRevision < 0 {
		return false
	}
	switch o.Kind {
	case OpSelect:
		return o.ReactID != "" && len(o.ReactID) <= maxOpID
	case OpRemove:
		return o.ReactID == ""
	}
	return false
}

// Frame is the react on a message and its owner, the user who set it.
type Frame struct {
	ReactID  string
	ReactKey string
	Owner    string
}

// Prior is the answer an earlier op with the same (user, device, op id) got. Only committed ops
// are remembered (APPLIED or NOOP): a refused op wrote nothing, so its resend is decided again.
type Prior struct {
	Op       FrameOp
	Code     Code
	EventSeq int64
	Frame    *Frame
	Revision int64
}

// FrameState is everything Decide needs, read under the message row's lock.
type FrameState struct {
	Prior       *Prior
	Member      bool // the actor is an active member of the conversation
	Exists      bool // the message exists
	Recalled    bool
	Frame       *Frame // nil = no frame
	OwnerMember bool   // the frame's owner is still an active member
	Revision    int64
	// Reacts maps each published react id to its key. A retired or unknown id is not in it.
	Reacts map[string]string
}

// Code is the outcome of an op, as the client sees it.
type Code string

const (
	Applied        Code = "APPLIED"
	Noop           Code = "NOOP"
	Conflict       Code = "CONFLICT"
	IDReuse        Code = "ID_REUSE"
	Forbidden      Code = "FORBIDDEN"
	UnknownMessage Code = "UNKNOWN_MESSAGE"
	UnknownFrame   Code = "UNKNOWN_FRAME"
)

// Decision is what to do with an op. Write means: store Frame (nil = delete) at Revision and
// append the event, no-op included (a no-op still takes an event_seq, so the log has no holes).
// Replay means: answer with the prior result (EventSeq, Frame, Revision) and write nothing. On a
// refusal Frame and Revision are the message's current state, which CONFLICT and FORBIDDEN carry.
type Decision struct {
	Code     Code
	Write    bool
	Replay   bool
	EventSeq int64
	Frame    *Frame
	Revision int64
}

// Decide runs the server checks in order: dedupe (ID_REUSE), membership and owner (FORBIDDEN),
// message (UNKNOWN_MESSAGE), react (UNKNOWN_FRAME), revision (CONFLICT), then no-op or apply.
// Dedupe comes first so a retry always gets its first answer, even after the sender lost access.
// The owner check comes before the revision, so a non-owner learns at once that the frame is not
// theirs instead of retrying a CONFLICT into the same refusal.
func Decide(s FrameState, op FrameOp, a Actor) Decision {
	if p := s.Prior; p != nil {
		if p.Op != op {
			return Decision{Code: IDReuse}
		}
		return Decision{Code: p.Code, Replay: true, EventSeq: p.EventSeq, Frame: p.Frame, Revision: p.Revision}
	}
	if !s.Member {
		return Decision{Code: Forbidden}
	}
	current := Decision{Frame: s.Frame, Revision: s.Revision}
	if s.Frame != nil && s.Frame.Owner != a.User && s.OwnerMember {
		current.Code = Forbidden
		return current
	}
	if !s.Exists || s.Recalled {
		return Decision{Code: UnknownMessage}
	}
	var next *Frame
	if op.Kind == OpSelect {
		key, ok := s.Reacts[op.ReactID]
		if !ok {
			return Decision{Code: UnknownFrame}
		}
		next = &Frame{ReactID: op.ReactID, ReactKey: key, Owner: a.User}
	}
	if op.BaseRevision != s.Revision {
		current.Code = Conflict
		return current
	}
	if sameReact(s.Frame, next) {
		return Decision{Code: Noop, Write: true, Frame: s.Frame, Revision: s.Revision}
	}
	return Decision{Code: Applied, Write: true, Frame: next, Revision: s.Revision + 1}
}

// sameReact: both empty, or the same react (the owner does not matter, only the owner can be here).
func sameReact(a, b *Frame) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.ReactID == b.ReactID
}

// Event kinds of a conversation's observation log.
const (
	EventMessageCreated = "message_created"
	EventFrameSelected  = "frame_selected"
	EventFrameRemoved   = "frame_removed"
)

// Event is one row of a conversation's observation log, in EventSeq order with no holes. A frame
// event carries the frame after the op (ReactID "" = none) and its revision; a no-op is an event too.
type Event struct {
	Conv        int64
	EventSeq    int64
	Kind        string
	MessageSeq  int64
	ActorUser   string
	ActorDevice string
	OpID        string
	ReactID     string
	Revision    int64
	Noop        bool
}

// EventFor is the event a committed op writes: Decide's frame and revision, numbered eventSeq.
func EventFor(op FrameOp, a Actor, d Decision, eventSeq int64) Event {
	e := Event{Conv: op.Conv, EventSeq: eventSeq, Kind: EventFrameSelected, MessageSeq: op.Seq,
		ActorUser: a.User, ActorDevice: a.Device, OpID: op.OpID, Revision: d.Revision, Noop: d.Code == Noop}
	if op.Kind == OpRemove {
		e.Kind = EventFrameRemoved
	}
	if d.Frame != nil {
		e.ReactID = d.Frame.ReactID
	}
	return e
}
