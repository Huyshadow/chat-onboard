package proto

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"reflect"
	"testing"
	"testing/iotest"
)

// TestFrameSplitAcrossReads (ZL-M7 A7, handbook ch06 "TCP = ordered bytes, not messages"): one
// SEND can reach the CS in many reads (a small MSS, a slow 3G link, Nagle). iotest.OneByteReader
// hands ReadFrame one byte per Read call, the worst case: the frame must still come out whole.
// A reader that did a single Read and parsed whatever arrived would work on localhost and fail
// on the first real network.
func TestFrameSplitAcrossReads(t *testing.T) {
	var buf bytes.Buffer
	in := SendBatchMsg{ConvID: 3, Items: []SendItem{{ClientMsgID: "c-9", Body: "chào bạn, tối nay ăn phở không?"}}}
	if err := WriteFrame(&buf, SendBatch, in); err != nil {
		t.Fatal(err)
	}
	typ, body, err := ReadFrame(iotest.OneByteReader(&buf))
	if err != nil || typ != SendBatch {
		t.Fatalf("ReadFrame = %v, %v", typ, err)
	}
	var out SendBatchMsg
	if err := json.Unmarshal(body, &out); err != nil || !reflect.DeepEqual(out, in) {
		t.Fatalf("got %+v (%v), want %+v", out, err, in)
	}
}

// TestTwoFramesInOneRead: the opposite case. Two frames written back to back can arrive in one
// read (a pipelined client, or Nagle coalescing). The length prefix is what tells ReadFrame where
// the first ends: the second must come out of the next call intact, not glued to the first.
func TestTwoFramesInOneRead(t *testing.T) {
	var buf bytes.Buffer
	WriteFrame(&buf, SendBatch, SendBatchMsg{ConvID: 1, Items: []SendItem{{ClientMsgID: "a", Body: "one"}}})
	WriteFrame(&buf, SendBatch, SendBatchMsg{ConvID: 1, Items: []SendItem{{ClientMsgID: "b", Body: "two"}}})
	for _, want := range []string{"a", "b"} {
		_, body, err := ReadFrame(&buf)
		if err != nil {
			t.Fatal(err)
		}
		var m SendBatchMsg
		json.Unmarshal(body, &m)
		if m.Items[0].ClientMsgID != want {
			t.Fatalf("got %q, want %q", m.Items[0].ClientMsgID, want)
		}
	}
	if _, _, err := ReadFrame(&buf); err != io.EOF {
		t.Fatalf("after both frames err = %v, want io.EOF (clean end between frames)", err)
	}
}

// TestPeerClosesMidFrame: the peer dies after sending half a frame. That is not a clean close
// (io.EOF, which the CS treats as "client left") but io.ErrUnexpectedEOF: the stream ended inside
// a message, so whatever was half-sent must not be acted on.
func TestPeerClosesMidFrame(t *testing.T) {
	client, server := net.Pipe()
	var buf bytes.Buffer
	WriteFrame(&buf, SendBatch, SendBatchMsg{ConvID: 1, Items: []SendItem{{ClientMsgID: "x", Body: "cut off"}}})
	go func() {
		client.Write(buf.Bytes()[:buf.Len()/2])
		client.Close()
	}()
	if _, _, err := ReadFrame(server); err != io.ErrUnexpectedEOF {
		t.Fatalf("err = %v, want io.ErrUnexpectedEOF", err)
	}
}
