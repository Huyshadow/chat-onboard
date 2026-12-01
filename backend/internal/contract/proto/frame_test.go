package proto

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
)

// TestRoundTrip proves WriteFrame and ReadFrame are inverses: what the client puts on the wire is
// exactly what the CS gets back, type byte included.
func TestRoundTrip(t *testing.T) {
	var buf bytes.Buffer
	in := SendBatchMsg{ConvID: 7, Items: []SendItem{{ClientMsgID: "c-1", Body: "ok tối gặp"}}}
	if err := WriteFrame(&buf, SendBatch, in); err != nil {
		t.Fatal(err)
	}
	typ, body, err := ReadFrame(&buf)
	if err != nil {
		t.Fatal(err)
	}
	if typ != SendBatch {
		t.Fatalf("type = %v, want SendBatch", typ)
	}
	var out SendBatchMsg
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(out, in) {
		t.Fatalf("got %+v, want %+v", out, in)
	}
}

// TestReadRejectsBadLength covers Review Focus #4: a hostile client claims a 0-byte or a
// 1 GiB frame. ReadFrame must refuse from the 4-byte header alone, before allocating anything.
func TestReadRejectsBadLength(t *testing.T) {
	for _, n := range []uint32{0, MaxFrame + 1, 1 << 30} {
		var hdr [4]byte
		binary.BigEndian.PutUint32(hdr[:], n)
		_, _, err := ReadFrame(bytes.NewReader(hdr[:]))
		if !errors.Is(err, ErrBadFrame) {
			t.Fatalf("length %d: err = %v, want ErrBadFrame", n, err)
		}
	}
}

// TestWriteRejectsOversized keeps the server honest too: it never emits a frame the client
// would have to reject.
func TestWriteRejectsOversized(t *testing.T) {
	var buf bytes.Buffer
	err := WriteFrame(&buf, SendBatch, SendBatchMsg{Items: []SendItem{{Body: strings.Repeat("x", MaxFrame)}}})
	if !errors.Is(err, ErrBadFrame) {
		t.Fatalf("err = %v, want ErrBadFrame", err)
	}
	if buf.Len() != 0 {
		t.Fatalf("wrote %d bytes for a rejected frame", buf.Len())
	}
}

// TestReadFrameMaxLimit (review finding #6): before HELLO the CS accepts only tiny frames, so
// an unauthenticated socket can't claim a 1 MiB buffer.
func TestReadFrameMaxLimit(t *testing.T) {
	var buf bytes.Buffer
	WriteFrame(&buf, Hello, HelloMsg{V: 1, User: strings.Repeat("u", 2000), Device: "d"})
	if _, _, err := ReadFrameMax(&buf, 1024); !errors.Is(err, ErrBadFrame) {
		t.Fatalf("err = %v, want ErrBadFrame", err)
	}
}

// TestReadFrameDoesNotTrustLength: a header claiming 1 MiB followed by EOF must fail with an
// I/O error, proving the body is read as it arrives rather than pre-allocated in full.
func TestReadFrameDoesNotTrustLength(t *testing.T) {
	var hdr [4]byte
	binary.BigEndian.PutUint32(hdr[:], MaxFrame)
	if _, _, err := ReadFrame(bytes.NewReader(hdr[:])); err == nil || errors.Is(err, ErrBadFrame) {
		t.Fatalf("err = %v, want an unexpected-EOF style error", err)
	}
}

// TestTypeStringNamesFrames: logs must say "DELIVER", not "7", and an unknown byte from a
// hostile client must print as Type(n) rather than panic on the table lookup.
func TestTypeStringNamesFrames(t *testing.T) {
	if Send.String() != "SEND" || Deliver.String() != "DELIVER" || Receipt.String() != "RECEIPT" {
		t.Fatalf("names: %s %s %s", Send, Deliver, Receipt)
	}
	if ReactAdd != 16 || ReactClear != 17 || EventSyncResult != 22 || ReactAck.String() != "REACT_ACK" ||
		ReactReject.String() != "REACT_REJECT" || Event.String() != "EVENT" || EventSyncResult.String() != "EVENT_SYNC_RESULT" {
		t.Fatalf("v4 react types moved or misnamed: %d %d %d %s %s %s", ReactAdd, ReactClear, EventSyncResult, ReactAck, Event, EventSyncResult)
	}
	if Reacts != 23 || ReactsResult != 24 || Reacts.String() != "REACTS" || ReactsResult.String() != "REACTS_RESULT" {
		t.Fatalf("catalogue frame types moved or misnamed: %d %d %s %s", Reacts, ReactsResult, Reacts, ReactsResult)
	}
	// v5 appends; the removed frames keep their numbers (reserved) so no number is ever reused.
	if MsgBatch != 25 || SyncNeeded != 26 || MsgBatch.String() != "MSG_BATCH" || SyncNeeded.String() != "SYNC_NEEDED" {
		t.Fatalf("v5 types moved or misnamed: %d %d %s %s", MsgBatch, SyncNeeded, MsgBatch, SyncNeeded)
	}
	if Deliver != 7 || Sync != 9 || SyncResult != 10 || Inbox != 11 || InboxResult != 12 {
		t.Fatalf("reserved numbers moved: %d %d %d %d %d", Deliver, Sync, SyncResult, Inbox, InboxResult)
	}
	// v7 (v1/3): READ / DELIVERED / RECEIPT keep their numbers with new payloads; READ_ACK appends.
	if Read != 8 || Delivered != 14 || Receipt != 15 || ReadAck != 29 || ReadAck.String() != "READ_ACK" {
		t.Fatalf("v7 receipt types moved or misnamed: %d %d %d %d %s", Read, Delivered, Receipt, ReadAck, ReadAck)
	}
	// v8 (v1/4): REACT and REACT_ACK_BATCH append after READ_ACK; the seven MR-1 react frames keep
	// their numbers (reserved).
	if React != 30 || ReactAckBatch != 31 || React.String() != "REACT" || ReactAckBatch.String() != "REACT_ACK_BATCH" {
		t.Fatalf("v8 react types moved or misnamed: %d %d %s %s", React, ReactAckBatch, React, ReactAckBatch)
	}
	// v9 (v1/5): REACT_READ appends after REACT_ACK_BATCH (reserved since v10); REACTS (23) and
	// REACTS_RESULT (24) keep their numbers, reserved (the catalogue is HTTP).
	if ReactRead != 32 || ReactRead.String() != "REACT_READ" {
		t.Fatalf("react read type moved or misnamed: %d %s", ReactRead, ReactRead)
	}
	// v10: REACT_SIGNAL appends after REACT_READ.
	if ReactSignal != 33 || ReactSignal.String() != "REACT_SIGNAL" {
		t.Fatalf("v10 react signal type moved or misnamed: %d %s", ReactSignal, ReactSignal)
	}
	if ProtocolVersion != 10 || MinProtocolVersion != 10 {
		t.Fatalf("protocol %d..%d, want 10..10 (v10: no compat)", MinProtocolVersion, ProtocolVersion)
	}
	if got := Type(200).String(); got != "Type(200)" {
		t.Fatalf("unknown type = %q", got)
	}
}

// TestChannelName: fan-out publishes and the CS subscribes through the same name; a drift
// between them silently drops every DELIVER.
func TestChannelName(t *testing.T) {
	if Channel("cs-2") != "cs:cs-2" {
		t.Fatalf("Channel = %q", Channel("cs-2"))
	}
}
