package proto

// React payloads for protocol v11 (spec docs/superpowers/specs/2026-12-03-react-log-design.md).
// Reactions have their own log: REACT_ACK_BATCH names the sender's committed rows, and REACT_SIGNAL
// tells other devices when to read the log over HTTP. REACT_READ (32) is reserved.

// ReactFlushMs is how often a client flushes its pending ops (one batch in flight per chat). The frame
// size bounds a batch, and the core allows up to 4096 log rows per message transaction.
// shared/limits.ts has the same flush interval.
const ReactFlushMs = 500

// Statuses of a REACT_ACK_BATCH. OK: the batch was decided (Seqs, Rejected). RateLimited: nothing was
// decided, resend the SAME batch after RetryAfterMs. Retry: the server could not decide it, resend.
const (
	ReactStatusOK          = "OK"
	ReactStatusRateLimited = "RATE_LIMITED"
	ReactStatusRetry       = "RETRY"
)

// Ops of a ReactOp.
const (
	ReactOpAdd   = "add"
	ReactOpClear = "clear"
)

// Rejection codes of a ReactRejected.
const (
	ReactForbidden      = "forbidden"       // not an active member
	ReactUnknownMessage = "unknown_message" // no such server_id, a recall row, or recalled
	ReactUnknownReact   = "unknown_react"   // the react key is not in the published catalogue
	ReactIDReused       = "id_reused"       // this client_react_id already named other content
	ReactLimit          = "limit"           // my count of this react is at the cap
)

// ReactOp is one op of a REACT batch. ClientReactID is drawn by the client and reused on every
// resend of the same op: the server answers with the seq of its first commit and never
// counts it twice. Op is "add" (Emoji names the react, its react_key) or "clear" (that emoji only
// when Emoji is set, all of mine on the message when it is not). Amount is an optional clear hint;
// the server computes the amount to remove. Effect is how the sender tapped:
// omitted for a click, "big" for a long press; the server does not store it, it only copies it into
// the REACT_SIGNAL. Msg is the message's server_id: an op on a message with no server_id yet is held
// back by the client until its ACK.
type ReactOp struct {
	ClientReactID string `json:"client_react_id"`
	Msg           int64  `json:"msg"`
	Op            string `json:"op"`
	Emoji         string `json:"emoji,omitempty"`
	Effect        string `json:"effect,omitempty"`
	Amount        int64  `json:"amount,omitempty"`
}

// ReactBatchMsg is a REACT: all pending ops of one conversation, in tap order. The server decides
// them one transaction per message and answers one REACT_ACK_BATCH. OverBudgetMs is set only on the
// CS to core call (never by a client): the CS found the device over its REACT budget and asks the core
// to answer from react_ops when every op is already known (a resend of an applied batch), and
// RATE_LIMITED otherwise, so "dedupe before the rate limit" holds with the bucket at the CS.
type ReactBatchMsg struct {
	Conv         int64     `json:"conv"`
	Ops          []ReactOp `json:"ops"`
	OverBudgetMs int64     `json:"over_budget_ms,omitempty"`
}

// ReactOpSeq identifies the committed log row for an applied op. For a clear that writes multiple
// rows, Seq is the last row of the op. A resend gets the same Seq.
type ReactOpSeq struct {
	ClientReactID string `json:"client_react_id"`
	Seq           int64  `json:"seq"`
}

// ReactRejected is an op that cannot apply (final, never retried): Code says why.
type ReactRejected struct {
	ClientReactID string `json:"client_react_id"`
	Code          string `json:"code"`
}

// ReactAckBatchMsg answers a REACT, one per batch. IDs are the batch's client_react_ids in op order.
// With Status OK, Seqs holds one log sequence per applied op in batch order and
// Rejected the ops that could not apply. RATE_LIMITED and RETRY decided nothing: resend the same
// batch (RetryAfterMs for RATE_LIMITED). It is never dropped by SYNC_NEEDED.
//
// ServerTs (optional) is the core's clock in Unix ms read after the batch's
// transactions committed, on an OK batch only. It is test and observability data: a client may ignore it.
// AckEnqueuedMs (optional, additive) is the CS's clock in Unix ms when it queued this ACK for the socket, on
// every ACK the CS queues (OK, RATE_LIMITED or RETRY): with ServerTs it splits the server's time into
// "core committed" and "CS queued", and the client's receive time minus it is the wire. A client may ignore it.
type ReactAckBatchMsg struct {
	Conv          int64           `json:"conv"`
	IDs           []string        `json:"ids"`
	Status        string          `json:"status"`
	RetryAfterMs  int64           `json:"retry_after_ms,omitempty"`
	ServerTs      int64           `json:"server_ts,omitempty"`
	AckEnqueuedMs int64           `json:"ack_enqueued_ms,omitempty"`
	Seqs          []ReactOpSeq    `json:"seqs,omitempty"`
	Rejected      []ReactRejected `json:"rejected,omitempty"`
}

// ReactSignalItem is one message of a REACT_SIGNAL: who changed its reactions last and, for a long
// press, the effect the receiver plays once its log read reaches the frame's seq. CommitMs (optional)
// is the core's clock in Unix ms after that change committed.
type ReactSignalItem struct {
	Msg      int64  `json:"msg"`
	By       string `json:"by"`
	Effect   string `json:"effect,omitempty"`
	CommitMs int64  `json:"commit_ms,omitempty"`
}

// ReactSignalMsg (REACT_SIGNAL, S to C push, v11) says "these messages' reactions changed, the chat's
// log is at seq": no counts, the receiver reads the reaction log over HTTP from its cursor, and skips
// the pull when its cursor is already at seq. Seq is the highest seq of every message in Msgs: the
// cursor is per chat, so a seq per message would tell the receiver nothing more. It is not in the pts
// log and not stored: a device that misses it learns the change from the next pull.
//
// EnqueuedMs and WrittenMs (optional, additive: a client may ignore them) are the CS's
// clock in Unix ms: when it queued this frame for the socket, and immediately before the writer wrote it. Their
// difference is the time the frame waited behind the socket's other frames (a throttled big group is held
// before it is queued, which is not counted here); commit_ms to enqueued_ms is the fan-out leg.
type ReactSignalMsg struct {
	Type       string            `json:"type"`
	Conv       int64             `json:"conv"`
	Seq        int64             `json:"seq"`
	Msgs       []ReactSignalItem `json:"msgs"`
	EnqueuedMs int64             `json:"enqueued_ms,omitempty"`
	WrittenMs  int64             `json:"written_ms,omitempty"`
}

// ReactSignalType is ReactSignalMsg.Type.
const ReactSignalType = "REACT_SIGNAL"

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
