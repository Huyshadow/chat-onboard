package application

import (
	"time"

	"github.com/huydang/backend/internal/domain/chat"
)

// Event is something the server (or the socket) told the client. The TCP adapter turns each frame
// into one Event and hands it to Engine.Handle; the Engine decides what to do and answers through
// Commands. This is the same split as the frontend's chat/application/engine.ts.
type Event interface{ isEvent() }

// Accepted is the server's ACK: the message is durable, with this seq. Pts and PtsCount (v5) are
// where it landed in this user's update log: the sending device gets no push of its own message,
// so the ACK is its update.
type Accepted struct {
	ClientMsgID, ServerMsgID string
	ConvID, Seq, TS          int64
	Pts, PtsCount            int64
}

// Pushed is a MSG_BATCH: updates of this user's log pushed live, in pts order.
type Pushed struct{ Updates []chat.Update }

// SyncNeeded is the CS saying it dropped pushes for this socket (it could not write them): the
// device calls getDifference.
type SyncNeeded struct{ Pts int64 }

// DifferenceResult is one getDifference page (HTTP). TooFar is set instead of Updates when the
// device is too far behind (or new): the client then reloads the conversations from history.
type DifferenceResult struct {
	Updates  []chat.Update
	Pts      int64
	More     bool
	TooFar   *chat.TooFar
	Receipts []chat.ReceiptState
}

// DifferenceFailed is a getDifference that got no answer. RetryAfter is the server's wait for a
// rate-limited call, 0 otherwise.
type DifferenceFailed struct {
	Err        string
	RetryAfter time.Duration
}

// HistoryResult is the newest page of one conversation's messages (HTTP), oldest first.
type HistoryResult struct {
	ConvID   int64
	Messages []chat.Message
	Receipts []chat.ReceiptState
}

// SendFailed is an ERROR that names a SEND (it carries the client_msg_id as Ref). Code decides
// what happens: "retry", "out_of_order" and "rate_limited" resend from the oldest unACKed message;
// anything else is final and the message is dropped from the outbox.
type SendFailed struct {
	Ref, Code, Message string
	Expect             int64 // with out_of_order: the dev_seq the server will accept next
	RetryAfterMs       int64 // with rate_limited: wait at least this long before resending
}

// RequestFailed is an ERROR without a Ref: a request that is not a SEND failed (READ, DELIVERED,
// a frame the server does not take). The client only reports it.
type RequestFailed struct {
	Code, Message string
	ConvID        int64
}

// ReceiptEvent is a live RECEIPT: another member's delivered and read cursors.
type ReceiptEvent struct{ Receipt chat.ReceiptState }

// Connected means a socket is up and the HELLO handshake is done. Every conversation's send queue
// starts again from its oldest message (server-side dedupe makes that safe), and the device calls
// getDifference for what it missed.
type Connected struct{}

// Disconnected means the socket is gone. Nothing is in flight any more.
type Disconnected struct{}

func (Accepted) isEvent()         {}
func (Pushed) isEvent()           {}
func (SyncNeeded) isEvent()       {}
func (DifferenceResult) isEvent() {}
func (DifferenceFailed) isEvent() {}
func (HistoryResult) isEvent()    {}
func (SendFailed) isEvent()       {}
func (RequestFailed) isEvent()    {}
func (ReceiptEvent) isEvent()     {}
func (Connected) isEvent()        {}
func (Disconnected) isEvent()     {}

// Commands is what the Engine asks the network to do. Each call writes one or more frames (or
// starts one HTTP call) and returns an error when that is impossible right now (no socket, no
// server address yet): the Engine then relies on the reconnect to try again, because every
// pending message is already in the saved outbox.
//
// Difference and History are asynchronous: they return at once and their answer comes back later
// as a DifferenceResult / DifferenceFailed / HistoryResult event, on another goroutine.
type Commands interface {
	Send(m PendingMessage) error
	SendBatch(conv int64, ms []PendingMessage) error // the frames in order; stops at the first error
	Delivered(conv, upTo int64) error
	Read(conv, upTo int64) error
	Difference(pts int64, more bool) error // more: the next page of the same catch-up (not rate-limited)
	History(conv int64) error
}

// Output is where the Engine shows the user what happened. Printf is a status line; Message shows
// one chat message (text is the body to show: decrypted, or flagged when it should have been
// encrypted); Receipt shows another member's cursors.
type Output interface {
	Printf(format string, args ...any)
	Message(m chat.Message, text string)
	Receipt(rc chat.ReceiptState)
}
