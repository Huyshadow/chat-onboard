// Package proto is the wire contract between a client (zcli, later DeskFlow) and a
// Connection Server. Artifact §2b.2: one persistent socket, small binary frames.
//
// A frame on the wire:
//
//	[ length: 4 bytes big-endian ][ type: 1 byte ][ payload: JSON ]
//	length = 1 + len(payload)
//
// This sandbox uses JSON so you can read frames in a hex dump. The framing is
// the part that matters: TCP is a byte stream with no message boundaries, so the length
// prefix is what lets the reader know where one message ends and the next begins.
package proto

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

// Type is the 1-byte frame kind. Values are part of the wire contract: never renumber,
// only append, or old clients will misread new servers.
type Type byte

const (
	Hello Type = iota + 1
	HelloOK
	Ping
	Pong
	Send    // reserved since v6 (v1/2): messages go in SEND_BATCH; the CS answers it with bad_request
	Ack     // reserved since v6: the answer is ACK_BATCH
	Deliver // reserved since v5 (v1/1): pushes are MSG_BATCH; the CS answers it with bad_request
	Read
	Sync        // reserved since v5: catch-up is GET /difference; bad_request
	SyncResult  // reserved since v5; bad_request
	Inbox       // reserved since v5: the conversation list comes from getDifference; bad_request
	InboxResult // reserved since v5; bad_request
	Error
	Delivered // C→S DeliveredMsg (v7 payload)
	Receipt   // S→C ReceiptMsg (v7 payload)

	// Multi-react (MR-1), v4. Reserved since v8 (v1/4): taps go in REACT, the state comes as `react`
	// updates, and the CS answers these with bad_request. Numbers 16-19 are the ones the RF-1 draft
	// used for its frame ops; that draft never shipped.
	ReactAdd        // reserved since v8
	ReactClear      // reserved since v8
	ReactAck        // reserved since v8
	ReactReject     // reserved since v8
	Event           // reserved since v8
	EventSync       // reserved since v8
	EventSyncResult // reserved since v8
	Reacts          // reserved since v9 (v1/5): the catalogue is HTTP; bad_request
	ReactsResult    // reserved since v9

	// v5 (v1/1, spec §6.1). Payloads in messages.go.
	MsgBatch   // S→C MsgBatchMsg: pushed updates of my log, in pts order
	SyncNeeded // S→C SyncNeededMsg: pushes were dropped, call getDifference

	// v6 (v1/2, spec §6.1). Payloads in messages.go.
	SendBatch // C→S SendBatchMsg: up to 12 messages of one conversation
	AckBatch  // S→C AckBatchMsg: one verdict per message, or the whole batch rate_limited / retry
	// v7 (v1/3, spec §6.4). READ (8), DELIVERED (14) and RECEIPT (15) keep their numbers with new
	// payloads (messages.go).
	ReadAck // S→C ReadAckMsg: where my READ landed in my log
	// v8 (v1/4, spec §6.5). Payloads in frames.go. The seven MR-1 frames (REACT_ADD .. EVENT_SYNC_RESULT,
	// 16-22) keep their numbers, reserved: the CS answers them with bad_request.
	React         // C→S ReactBatchMsg: the ops of one conversation (v10: no cap)
	ReactAckBatch // S→C ReactAckBatchMsg: seq per applied op and rejections, or the whole batch RATE_LIMITED / RETRY
	// v9 (v1/5, spec §6.5). REACTS (23) and REACTS_RESULT (24) keep their numbers, reserved: the
	// catalogue is HTTP only and the CS answers them with bad_request. REACT_READ is answered by
	// READ_ACK with its `react` field (Ruling R6).
	// REACT_READ (32) is reserved since v10: the cross-device "reaction read" is gone and the CS
	// answers it with bad_request.
	ReactRead // reserved since v10
	// v10 (spec 2026-12-01 react SIGNAL + pull). REACT (30) and REACT_ACK_BATCH (31) keep their numbers
	// with new payloads (frames.go).
	ReactSignal // S→C ReactSignalMsg: these messages' reactions changed, pull by rev
)

// MaxFrame caps a frame at 1 MiB. Without a cap, a client that sends the header
// 0xFFFFFFFF makes the server allocate 4 GiB: one TCP packet takes down a node holding
// 500K other users. Every length field from the network is an attacker-controlled number.
const MaxFrame = 1 << 20

// ErrBadFrame means the length header is 0 or above MaxFrame. The only safe reaction is to
// drop the connection: after a bad length we no longer know where the next frame starts.
var ErrBadFrame = errors.New("proto: bad frame length")

var typeNames = [...]string{"?", "HELLO", "HELLO_OK", "PING", "PONG", "SEND", "ACK", "DELIVER",
	"READ", "SYNC", "SYNC_RESULT", "INBOX", "INBOX_RESULT", "ERROR", "DELIVERED", "RECEIPT",
	"REACT_ADD", "REACT_CLEAR", "REACT_ACK", "REACT_REJECT", "EVENT", "EVENT_SYNC", "EVENT_SYNC_RESULT",
	"REACTS", "REACTS_RESULT", "MSG_BATCH", "SYNC_NEEDED", "SEND_BATCH", "ACK_BATCH", "READ_ACK", "REACT", "REACT_ACK_BATCH", "REACT_READ", "REACT_SIGNAL"}

// String prints the frame type the way the spec names it, so logs read "SEND" not "5".
func (t Type) String() string {
	if int(t) < len(typeNames) {
		return typeNames[t]
	}
	return fmt.Sprintf("Type(%d)", byte(t))
}

// WriteFrame encodes v as JSON and writes one complete frame with a single w.Write call.
// Callers must still make sure only one goroutine writes to a socket at a time: the CS uses a
// single writer goroutine per session, zcli a mutex. If a write fails partway, the stream is
// out of sync and the connection must be closed.
func WriteFrame(w io.Writer, t Type, v any) error {
	body, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if len(body)+1 > MaxFrame {
		return ErrBadFrame
	}
	buf := make([]byte, 5+len(body))
	binary.BigEndian.PutUint32(buf[0:4], uint32(len(body)+1))
	buf[4] = byte(t)
	copy(buf[5:], body)
	_, err = w.Write(buf)
	return err
}

// ReadFrame blocks until one whole frame (up to MaxFrame) has arrived and returns its type and
// raw JSON payload.
func ReadFrame(r io.Reader) (Type, []byte, error) {
	return ReadFrameMax(r, MaxFrame)
}

// ReadFrameMax is ReadFrame with a caller-chosen size limit. The CS uses a tiny limit before
// HELLO, so an unauthenticated socket can't make the server reserve a big buffer.
//
// Two details matter:
//   - A single conn.Read may return half a frame (TCP delivers bytes, not messages), so we keep
//     reading until we have exactly the bytes the header promised.
//   - We don't allocate the claimed length up front. io.CopyN into a growing buffer only uses
//     memory for bytes that actually arrived, so "claim 1 MiB, send nothing" costs ~nothing.
func ReadFrameMax(r io.Reader, limit uint32) (Type, []byte, error) {
	var hdr [4]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, nil, err
	}
	n := binary.BigEndian.Uint32(hdr[:])
	if n == 0 || n > limit {
		return 0, nil, ErrBadFrame
	}
	var buf bytes.Buffer
	buf.Grow(int(min(n, 4096)))
	if _, err := io.CopyN(&buf, r, int64(n)); err != nil {
		if errors.Is(err, io.EOF) {
			err = io.ErrUnexpectedEOF
		}
		return 0, nil, err
	}
	b := buf.Bytes()
	return Type(b[0]), b[1:], nil
}
