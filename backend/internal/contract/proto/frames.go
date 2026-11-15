package proto

// Reaction Framing payloads (RF-1, protocol v4). Field names follow the reaction harness contract
// (frontend/tests/helpers/reaction/contract.ts), so the same client code talks to the harness
// server and to this one. Ids, seqs and revisions travel as decimal strings (`,string`): the
// client keeps them as strings and never loses precision past 2^53.

// Outcomes of a FRAME_ACK and codes of a FRAME_REJECT.
const (
	FrameApplied = "APPLIED"
	FrameNoop    = "NOOP"

	FrameConflict       = "CONFLICT"        // base_revision is stale; current is the frame now
	FrameIDReuse        = "ID_REUSE"        // this op_id already committed with other content
	FrameForbidden      = "FORBIDDEN"       // not a member, or another member owns the frame (current)
	FrameUnknownMessage = "UNKNOWN_MESSAGE" // no such message, or it was recalled
	FrameUnknownFrame   = "UNKNOWN_FRAME"   // the react is not in the published catalogue
)

// Event kinds.
const (
	EventMessageCreated = "message_created"
	EventFrameSelected  = "frame_selected"
	EventFrameRemoved   = "frame_removed"
)

// FrameOpMsg is a FRAME_SELECT (FrameAssetID set) or a FRAME_REMOVE (empty). OpID is drawn by the
// client and reused on every resend: the server answers a resend with the first answer.
type FrameOpMsg struct {
	OpID         string `json:"op_id"`
	ConvID       int64  `json:"conversation_id,string"`
	MessageSeq   int64  `json:"message_seq,string"`
	FrameAssetID string `json:"frame_asset_id,omitempty"`
	BaseRevision int64  `json:"base_revision,string"`
}

// FrameAckMsg answers a committed op. FrameAssetID is nil when the message has no frame.
type FrameAckMsg struct {
	OpID          string  `json:"op_id"`
	Outcome       string  `json:"outcome"`
	ConvID        int64   `json:"conversation_id,string"`
	MessageSeq    int64   `json:"message_seq,string"`
	EventSeq      int64   `json:"event_seq,string"`
	FrameAssetID  *string `json:"frame_asset_id"`
	FrameRevision int64   `json:"frame_revision,string"`
}

// FrameCurrent is a message's frame at the time of a refusal.
type FrameCurrent struct {
	FrameAssetID  *string `json:"frame_asset_id"`
	FrameRevision int64   `json:"frame_revision,string"`
}

// FrameRejectMsg answers a refused op; nothing was written. CONFLICT and an owner FORBIDDEN carry
// Current, so the client can retry on it (CONFLICT, once) or show the owner's frame (FORBIDDEN).
type FrameRejectMsg struct {
	OpID    string        `json:"op_id"`
	Code    string        `json:"code"`
	Current *FrameCurrent `json:"current,omitempty"`
}

// EventMsg is one row of a conversation's observation log: a message was created, or its frame
// was selected or removed. EventSeq orders them per conversation, with no holes: a no-op op is an
// event too (IsNoop), so a client applies events strictly one after the other.
type EventMsg struct {
	ConvID        int64   `json:"conversation_id,string"`
	EventSeq      int64   `json:"event_seq,string"`
	Kind          string  `json:"kind"`
	MessageSeq    int64   `json:"message_seq,string"`
	ActorUser     string  `json:"actor_user_id"`
	ActorDevice   string  `json:"actor_device_id"`
	OpID          string  `json:"op_id"`
	FrameAssetID  *string `json:"frame_asset_id"`
	FrameRevision int64   `json:"frame_revision,string"`
	IsNoop        bool    `json:"is_noop"`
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
// highest event_seq when the page was read.
type EventSyncResultMsg struct {
	ConvID    int64      `json:"conversation_id,string"`
	Events    []EventMsg `json:"events"`
	HighWater int64      `json:"high_water,string"`
	HasMore   bool       `json:"has_more,omitempty"`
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

// FrameOpRequest is a frame op as the CS hands it to a core (POST /frames). Remove tells a
// FRAME_REMOVE from a FRAME_SELECT, which the socket told apart by frame type.
type FrameOpRequest struct {
	Remove bool       `json:"remove,omitempty"`
	Op     FrameOpMsg `json:"op"`
}

// FrameOpReply is the core's answer to POST /frames: exactly one of Ack and Reject.
type FrameOpReply struct {
	Ack    *FrameAckMsg    `json:"ack,omitempty"`
	Reject *FrameRejectMsg `json:"reject,omitempty"`
}
