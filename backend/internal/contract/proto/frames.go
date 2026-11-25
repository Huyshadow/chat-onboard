package proto

// Multi-react payloads (MR-1, protocol v4). Field names follow the reaction harness contract
// (frontend/tests/helpers/reaction/contract.ts), so the same client code talks to the harness
// server and to this one. Ids, seqs, counts and revisions travel as decimal strings (`,string`):
// the client keeps them as strings and never loses precision past 2^53.

// Outcomes of a REACT_ACK and codes of a REACT_REJECT.
const (
	ReactApplied = "APPLIED"
	ReactNoop    = "NOOP" // nothing changed: at the cap, or nothing to clear

	ReactIDReuse        = "ID_REUSE"        // this op_id already committed with other content
	ReactForbidden      = "FORBIDDEN"       // not an active member
	ReactUnknownMessage = "UNKNOWN_MESSAGE" // no such message, or it was recalled
	ReactUnknownFrame   = "UNKNOWN_FRAME"   // the react is not in the published catalogue
)

// Event kinds.
const (
	EventMessageCreated   = "message_created"
	EventReactionAdded    = "reaction_added"
	EventReactionsCleared = "reactions_cleared"
)

// ReactOpMsg is a REACT_ADD (ReactID and Delta set) or a REACT_CLEAR (neither). OpID is drawn by
// the client and reused on every resend: the server answers a resend with the first answer and
// never adds twice. Taps made while an op is in flight go in the NEXT op, with a new op_id.
type ReactOpMsg struct {
	OpID       string `json:"op_id"`
	ConvID     int64  `json:"conversation_id,string"`
	MessageSeq int64  `json:"message_seq,string"`
	ReactID    string `json:"react_id,omitempty"`
	Delta      int64  `json:"delta,string,omitempty"`
	// Effect is how the sender tapped: "" or "tap" for a click, "big" for a long press. Only the
	// message author's pill reads it, to play the same animation the sender saw.
	Effect string `json:"effect,omitempty"`
}

// ReactAckMsg answers a committed op with the sender's ABSOLUTE count of the react after it (0 and
// no react for a clear) and the message's revision.
type ReactAckMsg struct {
	OpID       string  `json:"op_id"`
	Outcome    string  `json:"outcome"`
	ConvID     int64   `json:"conversation_id,string"`
	MessageSeq int64   `json:"message_seq,string"`
	EventSeq   int64   `json:"event_seq,string"`
	ReactKey   *string `json:"react_key"`
	Count      int64   `json:"count,string"`
	Revision   int64   `json:"revision,string"`
}

// ReactRejectMsg answers a refused op; nothing was written. It never carries reaction data: a
// refused sender may not be a member.
type ReactRejectMsg struct {
	OpID string `json:"op_id"`
	Code string `json:"code"`
}

// EventMsg is one row of a conversation's observation log: a message was created, a member's
// count of a react was set (reaction_added, with the ABSOLUTE count), or a member's reacts were
// cleared. EventSeq orders them per conversation, with no holes: a no-op op is an event too
// (IsNoop), so a client applies events strictly one after the other.
type EventMsg struct {
	ConvID      int64   `json:"conversation_id,string"`
	EventSeq    int64   `json:"event_seq,string"`
	Kind        string  `json:"kind"`
	MessageSeq  int64   `json:"message_seq,string"`
	ActorUser   string  `json:"actor_user_id"`
	ActorDevice string  `json:"actor_device_id"`
	OpID        string  `json:"op_id"`
	ReactKey    *string `json:"react_key"`
	Count       int64   `json:"count,string"`
	Revision    int64   `json:"revision,string"`
	IsNoop      bool    `json:"is_noop"`
	Effect      string  `json:"effect,omitempty"` // "big" for a long press (see ReactOpMsg.Effect)
}

// EventSyncMsg asks for the events after AfterEventSeq. ThroughEventSeq (0 = no bound) is the
// high-water mark of the catch-up's first page, so later pages end at the same point.
type EventSyncMsg struct {
	ConvID          int64 `json:"conversation_id,string"`
	AfterEventSeq   int64 `json:"after_event_seq,string"`
	ThroughEventSeq int64 `json:"through_event_seq,string,omitempty"`
	Limit           int   `json:"limit,omitempty"`
}

// EventSyncResultMsg is one page of events in event_seq order. HighWater is the conversation's
// highest event_seq when the page was read. PrunedThrough (RC-30) is set when the events asked for
// are older than the server keeps (7 days or more): the page starts past it, and the client moves
// its cursor there and reloads reactions from message SYNC, which carries every message's counts.
type EventSyncResultMsg struct {
	ConvID        int64      `json:"conversation_id,string"`
	Events        []EventMsg `json:"events"`
	HighWater     int64      `json:"high_water,string"`
	HasMore       bool       `json:"has_more,omitempty"`
	PrunedThrough int64      `json:"pruned_through,string,omitempty"`
}

// EventSyncPageSize is the default and the largest page of an EVENT_SYNC.
const EventSyncPageSize = 200

// ReactMsg is one published react as a client caches it. Paths are relative to the client's asset
// root; AnimationPath is left out for a react with no animation.
type ReactMsg struct {
	ReactID       string `json:"react_id"`
	ReactKey      string `json:"react_key"`
	Renderer      string `json:"renderer"`
	StaticPath    string `json:"static_path"`
	AnimationPath string `json:"animation_path,omitempty"`
	SHA256        string `json:"sha256"`
}

// ReactsResultMsg is the published catalogue, ordered by react id.
type ReactsResultMsg struct {
	Reacts []ReactMsg `json:"reacts"`
}

// ReactOpRequest is a react op as the CS hands it to a core (POST /frames). Clear tells a
// REACT_CLEAR from a REACT_ADD, which the socket told apart by frame type.
type ReactOpRequest struct {
	Clear bool       `json:"clear,omitempty"`
	Op    ReactOpMsg `json:"op"`
}

// ReactOpReply is the core's answer to POST /frames: exactly one of Ack and Reject.
type ReactOpReply struct {
	Ack    *ReactAckMsg    `json:"ack,omitempty"`
	Reject *ReactRejectMsg `json:"reject,omitempty"`
}
