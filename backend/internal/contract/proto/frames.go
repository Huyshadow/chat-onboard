package proto

// React payloads (v1/4, protocol v8; spec §6.5). The old MR-1 op and event frames are reserved
// numbers now (frame.go). The published catalogue (REACTS) is unchanged.

// ReactBatchMax is how many taps one REACT holds, ReactFlushMs how often a client flushes its
// pending taps (one batch in flight per chat). shared/limits.ts has the same numbers.
const (
	ReactBatchMax = 12
	ReactFlushMs  = 300
)

// Rejection codes of a REACT_ACK_BATCH item (ReactAckItem.Code), after AckRejected.
const (
	ReactForbidden      = "forbidden"        // not an active member
	ReactUnknownMessage = "unknown_message"  // no such server_id, a recall row, or recalled
	ReactUnknownReact   = "unknown_react"    // the react key is not in the published catalogue
	ReactIDReused       = "id_reused"        // this client_react_id already named other content
	ReactLimit          = "limit"            // my count of this react is at the cap
	ReactNothingToClear = "nothing_to_clear" // a clear with none of my reacts on the message
)

// ReactItem is one tap of a REACT batch. ClientReactID is drawn by the client and reused on every
// resend of the same tap: the server answers a resend with the first answer and never counts it
// twice. Op is "add" (ReactKey names the react) or "clear" (all of my reacts on the message, no
// key). Effect is how the sender tapped: omitted for a click, "big" for a long press; only the
// message author's pill reads it, to play what the sender saw. ServerID is the message: a tap on
// a message with no server_id yet is held back by the client until its ACK (F7).
type ReactItem struct {
	ClientReactID string `json:"client_react_id"`
	ReactKey      string `json:"react_key,omitempty"`
	Op            string `json:"op"`
	Effect        string `json:"effect,omitempty"`
	ServerID      int64  `json:"server_id"`
}

// ReactBatchMsg is a REACT: up to ReactBatchMax taps of one conversation, in tap order. The server
// decides them in one transaction and answers one REACT_ACK_BATCH.
type ReactBatchMsg struct {
	ConvID int64       `json:"conv_id"`
	Items  []ReactItem `json:"items"`
}

// ReactAckItem is the verdict on one tap, in the batch's order. ok: counted now, or counted before
// (a resend): Rev is the message's reaction_revision after that tap (the ORIGINAL rev for a resend)
// and Pts the tap's `react` update in MY log (pts_count 1). The ACK saves nothing on the client:
// only the react update does, and the +1 overlay goes when the saved rev reaches Rev. rejected:
// refused on its own, final; Code says why.
type ReactAckItem struct {
	ClientReactID string `json:"client_react_id"`
	Status        string `json:"status"`
	Code          string `json:"code,omitempty"`
	Rev           int64  `json:"rev,omitempty"`
	Pts           int64  `json:"pts,omitempty"`
	PtsCount      int64  `json:"pts_count,omitempty"`
}

// ReactAckBatchMsg answers a REACT. Status "" means Items holds one verdict per tap. Otherwise the
// whole batch got one answer and nothing of it was decided (as for ACK_BATCH): rate_limited (resend
// the SAME batch after RetryAfterMs) or retry (the server could not decide it; resend the same
// batch). It is never dropped by SYNC_NEEDED.
type ReactAckBatchMsg struct {
	ConvID       int64          `json:"conv_id"`
	Status       string         `json:"status,omitempty"`
	RetryAfterMs int64          `json:"retry_after_ms,omitempty"`
	Items        []ReactAckItem `json:"items,omitempty"`
}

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
