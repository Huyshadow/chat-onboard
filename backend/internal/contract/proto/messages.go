package proto

// Payload shapes for each frame type. These JSON field names are the contract DeskFlow's
// chat process will parse, so treat a rename here like a breaking API change.

// ProtocolVersion is sent in HELLO. A server that sees a version it doesn't speak can
// refuse cleanly instead of misreading frames (spec: bump `v` on any shape change).
// v2 (ZL-M4): recall (kind/ref_seq/recalled), DELIVERED and RECEIPT frames.
// v3 (ZL-M7): end-to-end encrypted messages (Message.Sealed / SendMsg.Sealed).
// v4 (RF-1): Reaction Framing frames (frames.go), and event_seq / frame fields on messages and ACKs.
// v5 (v2 sync): Snowflake server_id instead of seq, the per-device queue (PUSH / PULL / VERIFY /
// PUSH_MISS / SYNC_NEEDED by action_id), SEND_BATCH / ACK_BATCH, receipts by server_id. Not
// compatible with v1-v4: every volume and client starts fresh (spec D1).
const ProtocolVersion = 5

// MinProtocolVersion is the oldest version the CS still accepts: only v5.
const MinProtocolVersion = 5

// KindRecall is SendMsg.Kind / Message.Kind for a recall (ZL-M4). A normal message has no
// kind on the wire, so v1 frames are byte-for-byte unchanged.
const KindRecall = "recall"

// ChannelAuthRevoked is the Redis pub/sub channel the auth service publishes a revoked session id
// on (logout, refresh-token reuse, `chat user disable`). Every CS subscribes and closes the
// connections whose HELLO token carried that sid. Unlike the per-node cs:<node> channels it is
// not namespaced by Redis DB: pub/sub channels are global to a Redis server, and the one auth
// service and its CSes share a server by construction.
const ChannelAuthRevoked = "auth:revoked"

// HelloMsg is the first frame on every socket: who I am and which device I am.
// The device id is what makes multi-device work (artifact §5): one user, many sockets.
// Without CHAT_AUTH_SECRET there is no credential check; with it, Token is verified (edge ③).
//
// Token (ZL-M7 A9) is the device credential: a short-lived signed token naming this user and
// device, minted by a login service (`chat token` here). A CS started with CHAT_AUTH_SECRET
// refuses a HELLO whose token doesn't verify or names someone else. Optional, so the protocol
// version stays the same and a v1 client (DeskFlow) works against a CS without a secret.
type HelloMsg struct {
	V      int    `json:"v"`
	User   string `json:"user"`
	Device string `json:"device"`
	Token  string `json:"token,omitempty"`
}

// HelloOKMsg tells the client which CS node it landed on, so the kill-a-CS demo can show
// "I was on cs-2, now I'm on cs-1" after a reconnect.
//
// Media (ZL-M3) is the base URL of the HTTP media service, e.g. "http://127.0.0.1:8001". File
// bytes go there, never over this socket. Optional, so the protocol version stays 1.
type HelloOKMsg struct {
	Node  string `json:"node"`
	Media string `json:"media,omitempty"`
}

// SendBatchMsg (SEND_BATCH) is up to 12 messages (64 KB) of one conversation, in the order the
// user typed them. A device has one batch per conversation in flight; with no ACK_BATCH in 10 s it
// resends the SAME batch: the server's dedupe answers the ones that already committed with DUP.
type SendBatchMsg struct {
	ConvID int64         `json:"conv_id"`
	Msgs   []OutgoingMsg `json:"msgs"`
}

// OutgoingMsg is one message of a SEND_BATCH. ClientMsgID is made before the bubble is drawn and
// never changes (the idempotency key). Kind "recall" carries RefServerID and nothing else.
// Sealed (v3) is the end-to-end encrypted payload, set instead of Body.
type OutgoingMsg struct {
	ClientMsgID string      `json:"client_msg_id"`
	Body        string      `json:"body,omitempty"`
	Attachment  *Attachment `json:"attachment,omitempty"`
	Kind        string      `json:"kind,omitempty"`
	RefServerID int64       `json:"ref_server_id,omitempty"`
	Sealed      []byte      `json:"sealed,omitempty"`
}

// Attachment is a reference to a file, never the file itself: a chat frame stays a few hundred
// bytes however big the photo is. The bytes go over HTTP to the media service (ZL-M3).
type Attachment struct {
	MediaID string `json:"media_id"`
	Name    string `json:"name"`
	Size    int64  `json:"size"`
	Mime    string `json:"mime"`
	SHA256  string `json:"sha256"`
}

// AckBatchMsg (ACK_BATCH) answers a SEND_BATCH with one result per message, in batch order.
type AckBatchMsg struct {
	ConvID  int64       `json:"conv_id"`
	Results []AckResult `json:"results"`
}

// AckResult is one message's outcome: OK or DUP (stored; DUP carries the first server_id),
// REJECTED (final, Code says why), RATE_LIMITED (resend this and the rest after RetryAfterMs).
type AckResult struct {
	ClientMsgID  string `json:"client_msg_id"`
	Status       string `json:"status"`
	ServerID     int64  `json:"server_id,omitempty"`
	TS           int64  `json:"ts,omitempty"`
	Code         string `json:"code,omitempty"`
	RetryAfterMs int64  `json:"retry_after_ms,omitempty"`
}

// ACK_BATCH statuses.
const (
	StatusOK          = "OK"
	StatusDup         = "DUP"
	StatusRejected    = "REJECTED"
	StatusRateLimited = "RATE_LIMITED"
)

// Message is one committed chat message, as a queue entry, PULL, PUSH_MISS and SYNC_BATCH carry
// it. ServerID (a 53-bit Snowflake) orders the conversation; ClientMsgID lets the sender's own
// devices match it to their pending row; TS is the mint time in unix ms.
type Message struct {
	ConvID       int64       `json:"conv_id"`
	ServerID     int64       `json:"server_id"`
	ClientMsgID  string      `json:"client_msg_id"`
	Sender       string      `json:"sender"`
	SenderDevice string      `json:"sender_device"`
	Body         string      `json:"body"`
	TS           int64       `json:"ts"`
	Attachment   *Attachment `json:"attachment,omitempty"`
	Kind         string      `json:"kind,omitempty"`          // "recall" or omitted (a normal message)
	RefServerID  int64       `json:"ref_server_id,omitempty"` // on a recall: the message it withdrew
	Recalled     bool        `json:"recalled,omitempty"`      // on an original: recalled, body and attachment are gone
	Sealed       []byte      `json:"sealed,omitempty"`
	// The message's reacts (MR-1) at ReactionRevision, carried by history pages.
	Reactions        []MessageReactMsg `json:"reactions,omitempty"`
	ReactionRevision int64             `json:"reaction_revision,omitempty"`
}

// MessageReactMsg is one member's count of one react on a message.
type MessageReactMsg struct {
	User     string `json:"user_id"`
	ReactKey string `json:"react_key"`
	Count    int64  `json:"count"`
}

// QueueEntry is one entry of a device's queue: PUSH sends one, PULL and PUSH_MISS pages of them.
// ActionID numbers the device's entries 1, 2, 3… with no holes. Kind "msg" carries the message;
// "react" carries the reaction change of rev Rev on message ServerID.
type QueueEntry struct {
	ActionID int64           `json:"action_id"`
	Kind     string          `json:"kind"`
	ConvID   int64           `json:"conv_id"`
	ServerID int64           `json:"server_id"`
	Rev      int64           `json:"rev,omitempty"`
	Msg      *Message        `json:"msg,omitempty"`
	React    *ReactChangeMsg `json:"react,omitempty"`
}

// ReactChangeMsg is what one reaction rev did: the member's count of ReactKey after an add or
// remove, or a clear of all of them (ReactKey "", Count 0). ClientReactID is the reacting
// device's id for the op, so it can clear its overlay when its own change comes back.
type ReactChangeMsg struct {
	User          string `json:"user_id"`
	Device        string `json:"device_id"`
	ReactKey      string `json:"react_key"`
	Op            string `json:"op"`
	Count         int64  `json:"count"`
	ClientReactID string `json:"client_react_id"`
}

// VerifyMsg (VERIFY) names the action_ids a device is missing between its ack point and its
// highest seen id, as inclusive [from, to] ranges; PUSH_MISS answers with exactly those entries.
type VerifyMsg struct {
	Ranges [][2]int64 `json:"ranges"`
}

// PushMissMsg (PUSH_MISS) is the answer to a VERIFY.
type PushMissMsg struct {
	Entries []QueueEntry `json:"entries"`
}

// SyncNeededMsg (SYNC_NEEDED) tells a device it fell far behind: it PULLs from its ack point
// instead of receiving a burst of PUSH frames. No fields.
type SyncNeededMsg struct{}

// PullResultMsg is one page of GET /pull?from_action_id=: the entries after it, whether more
// follow, and the device's newest action_id.
type PullResultMsg struct {
	Entries      []QueueEntry `json:"entries"`
	HasMore      bool         `json:"has_more"`
	LastActionID int64        `json:"last_action_id"`
}

// PongMsg answers PING with the device's newest action_id, so a lost last PUSH is found without
// waiting for another one.
type PongMsg struct {
	LastActionID int64 `json:"last_action_id"`
}

// RegisterDeviceResult answers the CS's device registration after HELLO.
type RegisterDeviceResult struct {
	LastActionID int64 `json:"last_action_id"`
}

// ReadMsg (READ) and DeliveredMsg (DELIVERED) move one of the user's cursors in a conversation
// up to a server_id. They are cursors, not lists: only ever max-merged.
type ReadMsg struct {
	ConvID int64 `json:"conv_id"`
	UpToID int64 `json:"up_to_id"`
}

// DeliveredMsg: see ReadMsg.
type DeliveredMsg = ReadMsg

// DeliveredBatchMsg (DELIVERED_BATCH) is every conversation's delivered cursor at once, sent after
// a PULL brought a device up to date.
type DeliveredBatchMsg struct {
	Items []ReadMsg `json:"items"`
}

// SyncBatchMsg (SYNC_BATCH) asks for a page of one conversation's history below a server_id
// (0 = from the newest): older messages, and the refill after EVICTED. Not part of the queue.
type SyncBatchMsg struct {
	ConvID         int64 `json:"conv_id"`
	BeforeServerID int64 `json:"before_server_id,omitempty"`
	Limit          int   `json:"limit,omitempty"`
}

// SyncBatchResultMsg is one page of SYNC_BATCH, newest first, with the conversation's receipt
// snapshot on every page.
type SyncBatchResultMsg struct {
	ConvID   int64        `json:"conv_id"`
	Messages []Message    `json:"messages"`
	HasMore  bool         `json:"has_more"`
	Receipts []ReceiptMsg `json:"receipts,omitempty"`
}

// SyncPageSize bounds one SYNC_BATCH page; SyncPageBytes bounds it by encoded size (ZL-M6, audit
// S1): half a frame leaves room for the envelope and the receipt snapshot.
const (
	SyncPageSize  = 200
	SyncPageBytes = MaxFrame / 2
)

// InboxItem is one sidebar row: a pointer to a conversation, never the messages themselves.
type InboxItem struct {
	ConvID       int64 `json:"conv_id"`
	LastServerID int64 `json:"last_server_id"`
	ReadID       int64 `json:"read_id"`
	Unread       int64 `json:"unread"`
}

// InboxResultMsg answers INBOX: enough to draw the conversation list on cold start.
type InboxResultMsg struct {
	Items []InboxItem `json:"items"`
}

// ErrorMsg reports a failed request. Ref echoes the client_msg_id for a failed SEND so the
// client knows which pending message to keep pending. Ref is set for a SEND and NOTHING else:
// DeskFlow reads "ERROR with a ref" as "that SEND failed" and "ERROR without one" as "a
// SYNC/INBOX failed, restart the catch-up", so a made-up ref would stall its catch-up for good.
//
// Expect is set with CodeOutOfOrder: the dev_seq the server will accept next for that
// conversation, so the client knows where to resume.
//
// ConvID (ZL-M6) names the conversation of a failed SYNC, so the client can clear its one SYNC
// in flight for that conversation and ask again; without it a single 503 left zcli waiting for a
// SYNC_RESULT that would never come, and it ignored every later gap (audit C1).
type ErrorMsg struct {
	Code    string `json:"code"`
	Ref     string `json:"ref,omitempty"`
	Message string `json:"message,omitempty"`
	ConvID  int64  `json:"conv_id,omitempty"`

	// RetryAfterMs (ZL-M6) comes with CodeRateLimited: wait at least this long before resending.
	RetryAfterMs int64 `json:"retry_after_ms,omitempty"`
}

// Error codes. "retry" means "nothing was committed or it's safe to resend": thanks to
// dedupe, resending with the same client_msg_id can never create a duplicate. "forbidden" and
// "not_allowed" are final: the client drops the message and never resends it.
const (
	CodeForbidden  = "forbidden"
	CodeRetry      = "retry"
	CodeBadRequest = "bad_request"
	CodeNotAllowed = "not_allowed" // final: a recall the rules refuse (not yours, >24h, twice, unknown)

	// ZL-M9 identity refusals. Both are final (HTTP 403): the account or device was switched off,
	// so resending cannot help. A v1 socket gets "forbidden" instead (internal/cs/compat.go).
	CodeUserDisabled  = "user_disabled"  // final: the sender's account is disabled
	CodeDeviceRevoked = "device_revoked" // final: the sender's device was revoked

	// CodeRateLimited (ZL-M6, v2 only) is "retry" with a known wait: this device sends faster
	// than its per-device limit. Nothing was committed. A v1 socket gets plain "retry" instead,
	// because an old client treats every code it doesn't know as final and drops the message.
	CodeRateLimited = "rate_limited"

	// CodeEvicted answers a PULL from below the device's evicted_upto: those entries were trimmed,
	// so the device refills its chats from history (SYNC_BATCH). Never sent before step 5.
	CodeEvicted = "evicted"

	// Session auth refusals (auth-login). unauthenticated answers a HELLO whose token fails to
	// verify (it used to be bad_request, which stays for a malformed HELLO). session_revoked and
	// token_expired close a live socket: the account session ended (logout, reuse, disable) or the
	// access token ran out. The client fetches a fresh token and reconnects; none of these is a
	// SEND failure, so none carries a ref. A v1 socket gets bad_request / forbidden (compat.go).
	CodeUnauthenticated = "unauthenticated"
	CodeSessionRevoked  = "session_revoked"
	CodeTokenExpired    = "token_expired"
)

// ReceiptMsg (ZL-M4) is one user's progress in a conversation: every message up to DeliveredID is
// on one of their devices, every one up to ReadID has been read. Cursors, like READ, so a stale
// receipt can never undo a newer one.
type ReceiptMsg struct {
	ConvID      int64  `json:"conv_id"`
	User        string `json:"user"`
	DeliveredID int64  `json:"delivered_id"`
	ReadID      int64  `json:"read_id"`
}
