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
	in := SendBatchMsg{ConvID: 7, Msgs: []OutgoingMsg{{ClientMsgID: "c-1", Body: "ok tối gặp"}}}
	if err := WriteFrame(&buf, Send, in); err != nil {
		t.Fatal(err)
	}
	typ, body, err := ReadFrame(&buf)
	if err != nil {
		t.Fatal(err)
	}
	if typ != Send {
		t.Fatalf("type = %v, want Send", typ)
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
	err := WriteFrame(&buf, SendBatch, SendBatchMsg{Msgs: []OutgoingMsg{{Body: strings.Repeat("x", MaxFrame)}}})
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
	if ReactAdd != 16 || ReactClear != 17 || EventSyncResult != 22 || Reacts != 23 || ReactsResult != 24 {
		t.Fatalf("v4 types moved: %d %d %d %d %d (numbers are never reused)", ReactAdd, ReactClear, EventSyncResult, Reacts, ReactsResult)
	}
	if got := Type(200).String(); got != "Type(200)" {
		t.Fatalf("unknown type = %q", got)
	}
}

// TestTypeNamesV5: the v5 frames are appended after REACTS_RESULT with the diagram's names, so
// logs read like the sequence diagram and no older number is reused.
func TestTypeNamesV5(t *testing.T) {
	want := map[Type]struct {
		n    byte
		name string
	}{
		SendBatch: {25, "SEND_BATCH"}, AckBatch: {26, "ACK_BATCH"}, Push: {27, "PUSH"}, Verify: {28, "VERIFY"},
		PushMiss: {29, "PUSH_MISS"}, SyncNeeded: {30, "SYNC_NEEDED"}, React: {31, "REACT"}, ReactAckV2: {32, "REACT_ACK_V2"},
		SyncBatch: {33, "SYNC_BATCH"}, SyncBatchResult: {34, "SYNC_BATCH_RESULT"}, DeliveredBatch: {35, "DELIVERED_BATCH"},
	}
	for typ, w := range want {
		if byte(typ) != w.n || typ.String() != w.name {
			t.Errorf("%s = %d, want %s = %d", typ, byte(typ), w.name, w.n)
		}
	}
	if ProtocolVersion != 5 || MinProtocolVersion != 5 {
		t.Fatalf("versions = %d/%d, want 5/5", ProtocolVersion, MinProtocolVersion)
	}
}

// TestServerIDJSONExact: a 53-bit server_id survives JSON as a plain number, the largest one a JS
// number holds exactly.
func TestServerIDJSONExact(t *testing.T) {
	const max = 1<<53 - 1
	var buf bytes.Buffer
	if err := WriteFrame(&buf, Push, QueueEntry{ActionID: 1, Kind: "msg", ServerID: max}); err != nil {
		t.Fatal(err)
	}
	_, payload, _ := ReadFrame(&buf)
	if !strings.Contains(string(payload), `"server_id":9007199254740991`) {
		t.Fatalf("payload %s does not carry the id as a plain number", payload)
	}
	var e QueueEntry
	if err := json.Unmarshal(payload, &e); err != nil || e.ServerID != max {
		t.Fatalf("decoded %d, %v; want %d", e.ServerID, err, int64(max))
	}
}

// TestChannelName: fan-out publishes and the CS subscribes through the same name; a drift
// between them silently drops every DELIVER.
func TestChannelName(t *testing.T) {
	if Channel("cs-2") != "cs:cs-2" {
		t.Fatalf("Channel = %q", Channel("cs-2"))
	}
}
