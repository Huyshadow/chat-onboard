package application

import (
	"time"

	"github.com/huydang/backend/internal/domain/chat"
)

// Event is something the server (or the socket) told the client. The TCP adapter turns each frame
// into one Event and hands it to Engine.Handle; the Engine decides what to do and answers through
// Commands. This is the same split as the frontend's chat/application/engine.ts.
type Event interface{ isEvent() }

// The answers to a SEND_BATCH (repeat contract/proto; an application package cannot import the
// contract, and a test in the TCP adapter keeps them equal).
const (
	AckOK          = "ok"
	AckDup         = "dup"
	AckRejected    = "rejected"
	BatchRateLimit = "rate_limited"
	BatchRetry     = "retry"
)

// AckBatch is the server's ACK_BATCH (v6) for the batch of ConvID in flight. Status is empty when
// Items carries one verdict per message, or rate_limited (wait RetryAfterMs) / retry for the whole
// batch, which then committed nothing.
type AckBatch struct {
	ConvID       int64
	Status       string
	RetryAfterMs int64
	Items        []AckItem
}

// AckItem is one message's verdict. ok and dup mean durable with this server_id (dup: an earlier
// try already committed it; these are its original values). Pts and PtsCount are where it landed
// in this user's update log: the sending device gets no push of its own message, so the ACK is
// its update. rejected is final, with Code saying why.
type AckItem struct {
	ClientMsgID, Status, Code, ServerMsgID string
	ServerID, TS, Pts, PtsCount            int64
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

// RequestFailed is an ERROR: a request failed (READ, DELIVERED, a frame the server does not take).
// Since v6 a SEND_BATCH is always answered by an ACK_BATCH, never an ERROR. The client only
// reports it.
type RequestFailed struct {
	Code, Message string
	ConvID        int64
}

// ReceiptEvent is a live RECEIPT: another member's delivered and read cursors.
type ReceiptEvent struct{ Receipt chat.ReceiptState }

// ReadAcked is a READ_ACK (v1/3): my READ of ConvID up to UpTo landed in my log at Pts (0 when it
// moved nothing). Like an ACK, it fills that pts in the inbound queue.
type ReadAcked struct{ ConvID, UpTo, Pts, PtsCount int64 }

// Connected means a socket is up and the HELLO handshake is done. Every conversation's send queue
// starts again from its oldest message, one batch in flight per conversation (server-side dedupe makes that safe), and the device calls
// getDifference for what it missed.
type Connected struct{}

// Disconnected means the socket is gone. Nothing is in flight any more.
type Disconnected struct{}

func (AckBatch) isEvent()         {}
func (Pushed) isEvent()           {}
func (SyncNeeded) isEvent()       {}
func (DifferenceResult) isEvent() {}
func (DifferenceFailed) isEvent() {}
func (HistoryResult) isEvent()    {}
func (RequestFailed) isEvent()    {}
func (ReceiptEvent) isEvent()     {}
func (ReadAcked) isEvent()        {}
func (Connected) isEvent()        {}
func (Disconnected) isEvent()     {}

// Commands is what the Engine asks the network to do. Each call writes one frame (or starts one
// HTTP call) and returns an error when that is impossible right now (no socket, no
// server address yet): the Engine then relies on the reconnect to try again, because every
// pending message is already in the saved outbox.
//
// Difference and History are asynchronous: they return at once and their answer comes back later
// as a DifferenceResult / DifferenceFailed / HistoryResult event, on another goroutine.
type Commands interface {
	SendBatch(conv int64, ms []PendingMessage) error // one SEND_BATCH of conv's messages, in order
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
