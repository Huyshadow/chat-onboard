package proto

// React payloads (protocol v10; spec docs/superpowers/specs/2026-12-01-react-signal-pull-design.md §3).
// Reactions are off the pts log: REACT is answered by REACT_ACK_BATCH with the counts, and everyone
// else gets a small REACT_SIGNAL and pulls the counts over HTTP. REACT_READ (32) is reserved. The
// published catalogue (REACTS) is unchanged.

// ReactFlushMs is how often a client flushes its pending ops (one batch in flight per chat). There
// is no cap on a batch's ops: the frame size limit (MaxFrame) is the only bound.
// shared/limits.ts has the same number.
const ReactFlushMs = 500

// Statuses of a REACT_ACK_BATCH. OK: the batch was decided (Msgs, Rejected). RateLimited: nothing was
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
// resend of the same op: the server answers a resend with the message's current state and never
// counts it twice. Op is "add" (Emoji names the react, its react_key) or "clear" (that emoji only
// when Emoji is set, all of mine on the message when it is not). Effect is how the sender tapped:
// omitted for a click, "big" for a long press; the server does not store it, it only copies it into
// the REACT_SIGNAL. Msg is the message's server_id: an op on a message with no server_id yet is held
// back by the client until its ACK.
type ReactOp struct {
	ClientReactID string `json:"client_react_id"`
	Msg           int64  `json:"msg"`
	Op            string `json:"op"`
	Emoji         string `json:"emoji,omitempty"`
	Effect        string `json:"effect,omitempty"`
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

// ReactMsgState is one message's reaction state after a batch: Rev is its reaction_rev, Counts the
// total per emoji, Mine the emojis I have on it, MineCounts my taps on each. Counts and Mine are
// never null on the wire; MineCounts is left out when empty, so an older frame relays unchanged.
type ReactMsgState struct {
	Msg        int64          `json:"msg"`
	Rev        int64          `json:"rev"`
	Counts     map[string]int `json:"counts"`
	Mine       []string       `json:"mine"`
	MineCounts map[string]int `json:"mine_counts,omitempty"` // my own taps per emoji in Mine
}

// ReactRejected is an op that cannot apply (final, never retried): Code says why.
type ReactRejected struct {
	ClientReactID string `json:"client_react_id"`
	Code          string `json:"code"`
}

// ReactAckBatchMsg answers a REACT, one per batch. IDs are the batch's client_react_ids in op order.
// With Status OK, Msgs holds one state per message of the batch (first appearance order) and
// Rejected the ops that could not apply. RATE_LIMITED and RETRY decided nothing: resend the same
// batch (RetryAfterMs for RATE_LIMITED). It is never dropped by SYNC_NEEDED.
//
// ServerTs (optional, additive: protocol stays v10) is the core's clock in Unix ms read after the batch's
// transactions committed, on an OK batch only. It is test and observability data: a client may ignore it.
type ReactAckBatchMsg struct {
	Conv         int64           `json:"conv"`
	IDs          []string        `json:"ids"`
	Status       string          `json:"status"`
	RetryAfterMs int64           `json:"retry_after_ms,omitempty"`
	ServerTs     int64           `json:"server_ts,omitempty"`
	Msgs         []ReactMsgState `json:"msgs,omitempty"`
	Rejected     []ReactRejected `json:"rejected,omitempty"`
}

// ReactSignalItem is one message of a REACT_SIGNAL: its reaction_rev now, who changed it and, for a
// long press, the effect the receiver plays once its pull applies that rev. CommitMs (optional, additive)
// is the core's clock in Unix ms after that rev committed: (msg, rev) names the commit, CommitMs says when.
type ReactSignalItem struct {
	Msg      int64  `json:"msg"`
	Rev      int64  `json:"rev"`
	By       string `json:"by"`
	Effect   string `json:"effect,omitempty"`
	CommitMs int64  `json:"commit_ms,omitempty"`
}

// ReactSignalMsg (REACT_SIGNAL, S to C push, v10) says "these messages' reactions changed": no
// counts, the receiver pulls them by rev over HTTP. It is not in the pts log and not stored: a
// device that misses it learns the change from the next pull.
type ReactSignalMsg struct {
	Type string            `json:"type"`
	Conv int64             `json:"conv"`
	Msgs []ReactSignalItem `json:"msgs"`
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
