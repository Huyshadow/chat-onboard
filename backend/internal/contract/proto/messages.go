package proto

// Payload shapes for each frame type. These JSON field names are the contract DeskFlow's
// chat process will parse, so treat a rename here like a breaking API change.

// ProtocolVersion is sent in HELLO. A server that sees a version it doesn't speak can
// refuse cleanly instead of misreading frames (spec: bump `v` on any shape change).
// v2 (ZL-M4): recall (kind/ref_seq/recalled), DELIVERED and RECEIPT frames.
// v3 (ZL-M7): end-to-end encrypted messages (Message.Sealed / SendMsg.Sealed).
// v4 (RF-1): Reaction Framing frames (frames.go), and event_seq / frame fields on messages and ACKs.
// v5 (v1/1, spec §6.1): per-user pts. Pushes are MSG_BATCH updates, a stalled socket gets
// SYNC_NEEDED, catch-up is GET /difference over HTTP; DELIVER, SYNC and INBOX are gone.
// v6 (v1/2, spec §6.1): SEND_BATCH → ACK_BATCH replace SEND → ACK (reserved numbers now); no
// dev_seq/inc and no out_of_order; every Message carries its client_msg_id.
// v7 (v1/3, spec §6.4): READ {conv_id, up_to} is answered by READ_ACK {pts}; DELIVERED carries
// every chat in one frame (items); RECEIPT is {delivered_id, read_id, read_at}; read updates.
// v8 (v1/4, spec §6.5): REACT {conv_id, items} → REACT_ACK_BATCH {items: {client_react_id, rev, pts}}
// replace REACT_ADD / REACT_CLEAR / REACT_ACK / REACT_REJECT; EVENT and EVENT_SYNC are gone (the
// seven numbers are reserved); a `react` update carries the message's full reaction set at its rev.
// v9 (v1/5, spec §6.5): REACT_READ {items: {conv_id, server_id, rev}} is answered by READ_ACK's
// `react` field and writes a `react_read` update to MY log only; REACTS and REACTS_RESULT are
// reserved (the catalogue is HTTP).
const ProtocolVersion = 9

// MinProtocolVersion is the oldest version the CS still accepts. v8 removed the react op frames
// and v9 the catalogue frames (no compat, v1/4 and v1/5), so the CS speaks v9 only.
const MinProtocolVersion = 9

// Receipt limits (v1/3; shared/limits.ts has the same numbers). A client debounces READ 300 ms
// per chat and batches DELIVERED every 150 ms (Zalo's delivered queue), at most 50 chats per
// frame (Zalo MAX_CHUNK_WS; more go in the next frame). The server refuses a bigger DELIVERED.
const (
	ReadDebounceMs    = 300
	DeliveredBatchMs  = 150
	MaxDeliveredItems = 50
)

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
//
// Pts (v5) is the client's position in its update log. The CS's reorder buffer starts from it: a
// pushed update past Pts+1 waits up to 200 ms for the ones before it (spec §10 F1).
type HelloMsg struct {
	V      int    `json:"v"`
	User   string `json:"user"`
	Device string `json:"device"`
	Token  string `json:"token,omitempty"`
	Pts    int64  `json:"pts"`
}

// HelloOKMsg tells the client which CS node it landed on, so the kill-a-CS demo can show
// "I was on cs-2, now I'm on cs-1" after a reconnect.
//
// Media (ZL-M3) is the base URL of the HTTP media service, e.g. "http://127.0.0.1:8001". File
// bytes go there, never over this socket. Optional, so the protocol version stays 1.
//
// ServerTS and LastClientMsgID (v5, spec §10 F3): the server's clock (unix ms), so the client can
// keep its offset, and the HIGHEST client_msg_id the server accepted from THIS device, so a client
// that lost its DB never mints an id it already used. LastClientMsgID is omitted only when the
// device never sent anything: if no core can answer, the CS refuses the HELLO with retry.
type HelloOKMsg struct {
	Node            string `json:"node"`
	Media           string `json:"media,omitempty"`
	ServerTS        int64  `json:"server_ts"`
	LastClientMsgID string `json:"last_client_msg_id,omitempty"`
}

// DeviceStateMsg is a core's answer to the CS's POST /hello: what HELLO_OK tells the device about
// itself, and Pts, the user's current pts on the server. The CS starts the session's push dedupe
// at min(HELLO.pts, Pts): a client ahead of a server that lost state is not trusted.
type DeviceStateMsg struct {
	LastClientMsgID string `json:"last_client_msg_id,omitempty"`
	Pts             int64  `json:"pts"`
}

// SEND_BATCH limits (v6, spec §6.1): a batch carries at most MaxBatchMsgs messages and at most
// MaxBatchBytes of items, measured as the JSON encoding of each item. A bigger batch is refused
// whole (bad_request); nothing of it is saved.
const (
	MaxBatchMsgs  = 12
	MaxBatchBytes = 64 << 10
)

// SendItem is one message of a SEND_BATCH. ClientMsgID is generated by the client BEFORE the
// first try and reused on every resend: it is the idempotency key (artifact §4, detail 1). The
// same id is never sent with other content (the server answers id_reused).
//   - Attachment (ZL-M3) points at a file already uploaded and completed over HTTP. Only MediaID
//     and Name are read from the client; the server fills the rest from its own record.
//   - Kind "recall" with RefSeq (ZL-M4) withdraws the sender's own message RefSeq. It is a message
//     in every other way, so it gets dedupe and the outbox for free. A recall travels alone in its
//     batch (Ruling R2).
//   - Sealed (ZL-M7): see Message.Sealed. The server dedupes and orders a sealed message exactly
//     like a plain one: ClientMsgID stays in the clear for that.
type SendItem struct {
	ClientMsgID string      `json:"client_msg_id"`
	Body        string      `json:"body"`
	Attachment  *Attachment `json:"attachment,omitempty"`
	Kind        string      `json:"kind,omitempty"`
	RefSeq      int64       `json:"ref_seq,omitempty"`
	Sealed      []byte      `json:"sealed,omitempty"`
}

// SendBatchMsg (v6, spec §6.1) sends up to MaxBatchMsgs messages of ONE conversation, in order.
// The server saves the batch in one transaction and answers one ACK_BATCH.
type SendBatchMsg struct {
	ConvID int64      `json:"conv_id"`
	Items  []SendItem `json:"items"`
}

// AckItem is the verdict on one message of a batch, in the batch's order.
//   - ok: saved now. dup: saved before (a resend); the fields are the ORIGINAL's. Both carry the
//     server_id, the message's server_msg_id/ts, and where it landed in the SENDER's
//     update log (pts, pts_count 1; 0 when those log rows were pruned).
//   - rejected: refused on its own, final; Code says why (id_reused, not_allowed,
//     attachment_unusable, forbidden, bad_request, user_disabled, device_revoked).
type AckItem struct {
	ClientMsgID string `json:"client_msg_id"`
	Status      string `json:"status"`
	Code        string `json:"code,omitempty"`
	ServerMsgID string `json:"server_msg_id,omitempty"`
	ServerID    int64  `json:"server_id,omitempty"`
	TS          int64  `json:"ts,omitempty"`
	Pts         int64  `json:"pts,omitempty"`
	PtsCount    int64  `json:"pts_count,omitempty"`
}

// AckBatchMsg answers a SEND_BATCH (v6, spec §6.1). Status "" means Items holds one verdict per
// message. Otherwise the whole batch got one answer and nothing of it was saved:
//   - rate_limited: the device or account sends too fast; resend the SAME batch after
//     RetryAfterMs. It never counts as a failure.
//   - retry: the server could not save it (a tx failure, no owner core); resend the same batch.
type AckBatchMsg struct {
	ConvID       int64     `json:"conv_id"`
	Status       string    `json:"status,omitempty"`
	RetryAfterMs int64     `json:"retry_after_ms,omitempty"`
	Items        []AckItem `json:"items,omitempty"`
}

// AckItem.Status and AckBatchMsg.Status values.
const (
	AckOK          = "ok"
	AckDup         = "dup"
	AckRejected    = "rejected"
	BatchRateLimit = "rate_limited"
	BatchRetry     = "retry"
)

// CodeAttachmentUnusable (v6) rejects one message of a batch whose attachment is not the
// sender's, not uploaded or not ready. Final for that message.
const CodeAttachmentUnusable = "attachment_unusable"

// Attachment is a reference to a file, never the file itself: a chat frame stays a few hundred
// bytes even when it shares a 200 MiB video. Receivers fetch the bytes from the media service.
type Attachment struct {
	MediaID string `json:"media_id"`
	Name    string `json:"name"`
	Size    int64  `json:"size"`
	Mime    string `json:"mime"`
	SHA256  string `json:"sha256"`
}

// Message is one committed chat message, as carried by an Update (MSG_BATCH, getDifference) and
// returned by history.
// ServerID orders messages inside one conversation; ServerMsgID is globally unique (UUIDv7,
// our stand-in for Snowflake) and is what clients dedupe redelivered frames by.
type Message struct {
	ConvID int64 `json:"conv_id"`
	// ClientMsgID (v6) is the sender's id for the message, on every message: the sender's devices
	// match their own unsent row by (sender, sender_device, client_msg_id), and every client keys
	// others' rows by it (Ruling R12). Like Zalo's cliMsgId, others can see it.
	ClientMsgID  string      `json:"client_msg_id,omitempty"`
	ServerID     int64       `json:"server_id"`
	ServerMsgID  string      `json:"server_msg_id"`
	Sender       string      `json:"sender"`
	SenderDevice string      `json:"sender_device"`
	Body         string      `json:"body"`
	TS           int64       `json:"ts"`
	Attachment   *Attachment `json:"attachment,omitempty"`

	Kind     string `json:"kind,omitempty"`     // "recall" or omitted (a normal message)
	RefSeq   int64  `json:"ref_seq,omitempty"`  // on a recall: the server_id it withdrew
	Recalled bool   `json:"recalled,omitempty"` // on an original: recalled, body and attachment are gone

	// Sealed (ZL-M7, protocol v3) is the end-to-end encrypted content of a message in an E2EE
	// conversation: a Sender Key message only the members' devices can open. Body is "" then.
	// base64 in JSON.
	Sealed []byte `json:"sealed,omitempty"`

	// The message's reacts: every member's count per react and the revision they are at. History
	// and too_far rows carry them (F8); a client replaces its copy only when ReactionRevision is
	// newer.
	Reactions        []MessageReactMsg `json:"reactions,omitempty"`
	ReactionRevision int64             `json:"reaction_revision,string,omitempty"`
}

// MessageReactMsg is one member's count of one react on a message.
type MessageReactMsg struct {
	User     string `json:"user_id"`
	ReactKey string `json:"react_key"`
	Count    int64  `json:"count,string"`
}

// ReadMsg (READ, v7) says "I have read conv up to server_id up_to". A cursor, not a list of
// message ids, which is what makes it safe to apply out of order. Answered by READ_ACK.
type ReadMsg struct {
	ConvID int64 `json:"conv_id"`
	UpTo   int64 `json:"up_to"`
}

// ReadAckMsg answers my READ (v1/3, Ruling R2): where its `read` update landed in MY log (pts,
// pts_count 1), so the reading device takes it into its inbound queue like an ACK. Pts and
// PtsCount are 0 when the READ moved nothing (up_to at or below my stored read_id). UpTo is the
// READ's up_to after the server clamped it to the last server_id.
//
// React (v9, Ruling R6) is set instead when this answers a REACT_READ: the conv_id / up_to / pts
// fields are then 0 and each item carries its own pts. A client tells the two answers apart by it.
type ReadAckMsg struct {
	ConvID   int64         `json:"conv_id"`
	UpTo     int64         `json:"up_to"`
	Pts      int64         `json:"pts"`
	PtsCount int64         `json:"pts_count"`
	React    *ReactReadAck `json:"react,omitempty"`
}

// ReactReadMax is how many reactions one REACT_READ holds, ReactReadMs how often a client flushes
// its pending ones (Zalo's react_seen queue). shared/limits.ts has the same numbers.
const (
	ReactReadMax = 50
	ReactReadMs  = 100
)

// ReactReadMsg (REACT_READ, v9) says "I have seen the reactions of these messages up to rev": the
// author's devices clear their unread reaction (C6) and do not replay the animation. A cursor per
// message, like READ, so a resend is harmless. Items on a chat I am not in, or on a message that
// does not exist, are dropped without an error. Answered by READ_ACK with `react`.
type ReactReadMsg struct {
	Items []ReactReadItem `json:"items"`
}

// ReactReadItem is one message of a REACT_READ: Rev is the message's reaction_rev I had seen.
type ReactReadItem struct {
	ConvID   int64 `json:"conv_id"`
	ServerID int64 `json:"server_id"`
	Rev      int64 `json:"rev"`
}

// ReactReadAck is READ_ACK's `react` payload: one item per REACT_READ item, in its order, with
// where its `react_read` update landed in MY log (pts, pts_count 1), or pts 0 / pts_count 0 for an
// item the server dropped. The reading device takes it into its inbound queue like an ACK.
type ReactReadAck struct {
	Items []ReactReadAckItem `json:"items"`
}

// ReactReadAckItem is the answer to one ReactReadItem.
type ReactReadAckItem struct {
	ConvID   int64 `json:"conv_id"`
	ServerID int64 `json:"server_id"`
	Pts      int64 `json:"pts"`
	PtsCount int64 `json:"pts_count"`
}

// DeliveredMsg (DELIVERED, v7) says "this device has stored each chat up to up_to": every chat
// with something owed in ONE frame, at most MaxDeliveredItems. No reply; each item is a cursor
// the server max-merges, and nothing is written to any log (F2a).
type DeliveredMsg struct {
	Items []DeliveredItem `json:"items"`
}

// DeliveredItem is one chat of a DELIVERED.
type DeliveredItem struct {
	ConvID int64 `json:"conv_id"`
	UpTo   int64 `json:"up_to"`
}

// ErrorMsg reports a failed request. Ref echoes a react op's op_id so the client knows which op
// failed, and is set for NOTHING else. Since v6 a SEND_BATCH is always answered by an ACK_BATCH
// (rate_limited, retry, or a verdict per message), never by an ERROR with a ref.
//
// ConvID (ZL-M6) names the conversation of a failed EVENT_SYNC, so the client can clear its one
// catch-up in flight for that conversation and ask again.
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
	// so resending cannot help.
	CodeUserDisabled  = "user_disabled"  // final: the sender's account is disabled
	CodeDeviceRevoked = "device_revoked" // final: the sender's device was revoked

	// CodeRateLimited (ZL-M6) is "retry" with a known wait: this device sends faster than its
	// per-device limit. Nothing was committed.
	CodeRateLimited = "rate_limited"

	// Session auth refusals (auth-login). unauthenticated answers a HELLO whose token fails to
	// verify (it used to be bad_request, which stays for a malformed HELLO). session_revoked and
	// token_expired close a live socket: the account session ended (logout, reuse, disable) or the
	// access token ran out. The client fetches a fresh token and reconnects; none of these is a
	// SEND failure, so none carries a ref.
	CodeUnauthenticated = "unauthenticated"
	CodeSessionRevoked  = "session_revoked"
	CodeTokenExpired    = "token_expired"

	// CodeIDReused (v5, spec §10 F3) is final: this device already used the client_msg_id for a
	// message in ANOTHER conversation (it minted an id twice, e.g. after losing its DB). Nothing
	// was written; the client must give the message a new id, never show it as sent.
	CodeIDReused = "id_reused"
)

// ReceiptMsg (RECEIPT, v7) is one member's progress in a conversation: every message up to
// DeliveredID is on one of their devices, every one up to ReadID has been read, at ReadAt (ms,
// server time read_id last moved; 0 if never). Watermarks that only go up: a client max-merges
// each field, so a late receipt can never undo a newer one (F2a).
type ReceiptMsg struct {
	ConvID      int64  `json:"conv_id"`
	User        string `json:"user"`
	DeliveredID int64  `json:"delivered_id"`
	ReadID      int64  `json:"read_id"`
	ReadAt      int64  `json:"read_at"`
}

// HeaderDifferenceContinue marks a GET /difference that follows a page answered with more=true
// (v1, spec §10 F5): the same catch-up loop, so it is not rate-limited. Value "1".
const HeaderDifferenceContinue = "X-Difference-Continue"

// Update is one entry of a user's update log (v1, spec §6.1): getDifference returns them, and
// MSG_BATCH pushes the same shape. Pts is the END of the range the write took and
// PtsCount its length, so a client at Pts-PtsCount applies it and one further behind has a gap.
//
// What it carries depends on Kind:
//   - message, recall: Message, the current row with its reactions and reaction_revision (F8).
//     A recall is its own row (kind "recall", ref_seq = the target).
//   - conv, member_add, member_remove: Conv, the conversation as it is now (G1), and ServerID,
//     the join/leave point (0 when the conversation had no message yet). A member_remove whose
//     Conv.Members no longer lists me means I was removed: the chat turns read-only.
//   - read (v1/3): Read, my current read_id in the conversation (it only goes up) and read_at;
//     ServerID is that READ's up_to. Only in my own log, so my other devices see it.
//   - react (v8): React, the message's full reaction set at its rev.
//   - react_read (v9): ReactRead, the message and the rev I have seen. Only in my own log, so my
//     other devices clear their unread reaction without an animation.
//
// Message or Conv may be missing when the row it names is gone (a log entry outlives nothing:
// user_updates has no payload, F2d, so getDifference joins the current state).
type Update struct {
	Pts      int64     `json:"pts"`
	PtsCount int64     `json:"pts_count"`
	Kind     string    `json:"kind"`
	ConvID   int64     `json:"conv_id"`
	ServerID int64     `json:"server_id,omitempty"`
	Message  *Message  `json:"message,omitempty"`
	Conv     *ConvInfo `json:"conv,omitempty"`
	Read     *ReadInfo `json:"read,omitempty"`
	// React (v8) is a `react` update's payload: the message's FULL reaction set at Rev.
	React *ReactUpdate `json:"react,omitempty"`
	// ReactRead (v9) is a `react_read` update's payload.
	ReactRead *ReactReadInfo `json:"react_read,omitempty"`
}

// ReactReadInfo is a react_read update's payload (v9): the message and the reaction_rev my REACT_READ
// said I had seen. A device applies it as "seen up to Rev" (max-merge), so an older one is a no-op.
type ReactReadInfo struct {
	ServerID int64 `json:"server_id"`
	Rev      int64 `json:"rev"`
}

// ReactUpdate is a react update's payload (v8, spec §8.8). Rows is every member's count per react
// on the message at Rev (empty after the last react was cleared, so it is never omitted): a client
// replaces its rows as a whole when Rev is newer than its saved reaction_rev, and skips it
// otherwise. A getDifference page joins the CURRENT set with the update's own Rev; a push carries
// the set at that Rev. Op is the tap that wrote it, so the tapping client matches its own +1 overlay
// by ClientReactID (D1); it is left out when its react_ops row is gone.
type ReactUpdate struct {
	ServerID int64             `json:"server_id"`
	Rev      int64             `json:"rev"`
	Rows     []MessageReactMsg `json:"rows"`
	Op       *ReactOpInfo      `json:"op,omitempty"`
}

// ReactOpInfo is who tapped what: Op is "add" or "clear", Effect "" (a click) or "big".
type ReactOpInfo struct {
	User          string `json:"user"`
	Device        string `json:"device"`
	ClientReactID string `json:"client_react_id"`
	ReactKey      string `json:"react_key,omitempty"`
	Op            string `json:"op"`
	Effect        string `json:"effect,omitempty"`
	Rev           int64  `json:"rev"`
}

// ReadInfo is a read update's payload (v1/3): my read_id now and when it moved (ms).
type ReadInfo struct {
	UpTo   int64 `json:"up_to"`
	ReadAt int64 `json:"read_at"`
}

// Update kinds, the values of Update.Kind.
const (
	UpdateMessage      = "message"
	UpdateRecall       = "recall"
	UpdateRead         = "read"
	UpdateReact        = "react"
	UpdateReactRead    = "react_read"
	UpdateConv         = "conv"
	UpdateMemberAdd    = "member_add"
	UpdateMemberRemove = "member_remove"
)

// ConvInfo is enough for a client to create or refresh a conversation row: the same conv_id,
// kind and title as GET /conversations, plus the active members' user ids. Title is the group's
// own title (null for a direct chat or an untitled group; the client names a direct chat after
// the other member).
type ConvInfo struct {
	ConvID  int64    `json:"conv_id"`
	Kind    string   `json:"kind"`
	Title   *string  `json:"title"`
	Members []string `json:"members"`
}

// DifferenceResult answers GET /difference?pts= (getDifference, v1 spec §6.1, §10 F5/F6).
//
//   - Updates are the log entries after pts, in pts order. A page holds at most 1000 updates or
//     512 KB; More says "call again from Pts" (with X-Difference-Continue: 1).
//   - Pts is the last update's pts, or the user's current pts when there is nothing newer.
//   - TooFar is set instead of Updates when pts is 0 (a new device), below what retention has
//     pruned, or ahead of the server's pts (the server lost state, e.g. a wiped dev database): the
//     client takes the snapshot's pts, clears the chats whose head moved (spec §11 D2) and reloads
//     history.
//   - Receipts are the other members' current cursors in the conversations this page touches
//     (F2a/G12): state, not log entries, because others' receipts are not in the pts log.
type DifferenceResult struct {
	Updates  []Update     `json:"updates"`
	Pts      int64        `json:"pts"`
	More     bool         `json:"more"`
	TooFar   *TooFar      `json:"too_far,omitempty"`
	Receipts []ReceiptMsg `json:"receipts,omitempty"`
}

// TooFar is the snapshot a client rebuilds from: its new pts and every conversation it is an
// active member of, with the head (last server_id) and my read cursor, read in one REPEATABLE
// READ transaction with Pts so nothing falls between them (F6).
type TooFar struct {
	Pts   int64      `json:"pts"`
	Convs []ConvHead `json:"convs"`
}

// ConvHead is one conversation in a TooFar snapshot. LastTS is its last message's time (Unix
// ms, 0 when empty): the client ranks chats by it, since last_server_id only counts messages.
type ConvHead struct {
	ConvID       int64 `json:"conv_id"`
	LastServerID int64 `json:"last_server_id"`
	ReadID       int64 `json:"read_id"`
	LastTS       int64 `json:"last_ts"`
}

// HistoryResult answers GET /history?conv_id=&before=&limit=: up to limit (≤ 50) messages of one
// conversation with server_id < before (the newest when before is omitted), oldest first, with
// reactions and reaction_revision (F8). Receipts (the other members' cursors) come with the
// first page only, the one without before.
type HistoryResult struct {
	ConvID   int64        `json:"conv_id"`
	Messages []Message    `json:"messages"`
	Receipts []ReceiptMsg `json:"receipts,omitempty"`
}

// MsgBatchMsg is a PUSH (v5, spec §6.1): updates of the receiving user's log, in pts order. The CS
// merges the pushes waiting for one socket into one frame and holds an update past a missing pts
// up to 200 ms for the missing one (F1), so a client normally applies a batch with no gap.
type MsgBatchMsg struct {
	Updates []Update `json:"updates"`
}

// SyncNeededMsg replaces pushes the CS could not write (spec §6.1, §10 F5): 20 or more updates
// stayed unwritten to this socket for over a second, so they were dropped. Pts is the highest one
// dropped; the client calls getDifference from its own pts. ACK_BATCH, READ_ACK, ERROR and
// RECEIPT frames are never dropped (F5).
type SyncNeededMsg struct {
	Pts int64 `json:"pts"`
}
