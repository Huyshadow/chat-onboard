package application

import "github.com/huydang/backend/internal/domain/chat"

// Event is something the server (or the socket) told the client. The TCP adapter turns each frame
// into one Event and hands it to Engine.Handle; the Engine decides what to do and answers through
// Commands. This is the same split as the frontend's chat/application/engine.ts.
type Event interface{ isEvent() }

// Accepted is the server's ACK: the message is durable, with this seq.
type Accepted struct {
	ClientMsgID, ServerMsgID string
	ConvID, Seq, TS          int64
}

// Delivered is a committed message pushed to this device (DELIVER).
type Delivered struct{ Message chat.Message }

// SendFailed is an ERROR that names a SEND (it carries the client_msg_id as Ref). Code decides
// what happens: "retry", "out_of_order" and "rate_limited" resend from the oldest unACKed message;
// anything else is final and the message is dropped from the outbox.
type SendFailed struct {
	Ref, Code, Message string
	Expect             int64 // with out_of_order: the dev_seq the server will accept next
	RetryAfterMs       int64 // with rate_limited: wait at least this long before resending
}

// SyncResult is one SYNC page.
type SyncResult struct {
	ConvID, FromSeq int64
	Messages        []chat.Message
	More            bool
	Receipts        []chat.ReceiptState
}

// SyncFailed is an ERROR without a Ref: a SYNC (or INBOX) failed. ConvID is 0 when the server did
// not say which conversation.
type SyncFailed struct {
	Code, Message string
	ConvID        int64
}

// ReceiptEvent is a live RECEIPT: another member's delivered and read cursors.
type ReceiptEvent struct{ Receipt chat.ReceiptState }

// InboxResult answers INBOX: one row per conversation.
type InboxResult struct{ Items []chat.InboxItem }

// Connected means a socket is up and the HELLO handshake is done. Every conversation's send queue
// starts again from its oldest message (server-side dedupe makes that safe).
type Connected struct{}

// Disconnected means the socket is gone. Nothing is in flight any more.
type Disconnected struct{}

func (Accepted) isEvent()     {}
func (Delivered) isEvent()    {}
func (SendFailed) isEvent()   {}
func (SyncResult) isEvent()   {}
func (SyncFailed) isEvent()   {}
func (ReceiptEvent) isEvent() {}
func (InboxResult) isEvent()  {}
func (Connected) isEvent()    {}
func (Disconnected) isEvent() {}

// Commands is what the Engine asks the network to do. Each call writes one or more frames and
// returns an error when there is no socket (or the write failed): the Engine then relies on the
// reconnect to resend, because every pending message is already in the saved outbox.
type Commands interface {
	Send(m PendingMessage) error
	SendBatch(conv int64, ms []PendingMessage) error // the frames in order; stops at the first error
	Sync(conv, from int64) error
	Delivered(conv, upTo int64) error
	Read(conv, upTo int64) error
	Inbox() error
}

// Output is where the Engine shows the user what happened. Printf is a status line; Message shows
// one chat message (text is the body to show: decrypted, or flagged when it should have been
// encrypted); Receipt shows another member's cursors.
type Output interface {
	Printf(format string, args ...any)
	Message(m chat.Message, text string)
	Receipt(rc chat.ReceiptState)
}
