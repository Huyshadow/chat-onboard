package proto_test

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"reflect"
	"testing"

	proto "github.com/huydang/backend/internal/contract/proto"
)

// These literal pre-move JSON fixtures pin field presence, numeric timestamps,
// base64 bytes and frame IDs. They are not derived from the relocated codecs.
func TestContractRoundTripPreservesLegacyFields(t *testing.T) {
	cases := []struct {
		name  string
		typ   byte
		value any
		wire  string
	}{
		{"v1 hello", 1, &proto.HelloMsg{}, `{"v":1,"user":"alice","device":"phone"}`},
		{"v2 hello", 1, &proto.HelloMsg{}, `{"v":2,"user":"bob","device":"laptop"}`},
		{"v3 hello", 1, &proto.HelloMsg{}, `{"v":3,"user":"alice","device":"phone","token":"credential"}`},
		{"v1 send", 5, &proto.SendMsg{}, `{"conv_id":7,"client_msg_id":"c-1","body":"hello"}`},
		{"attachment", 5, &proto.SendMsg{}, `{"conv_id":7,"client_msg_id":"c-2","body":"file","dev_seq":2,"inc":"life","attachment":{"media_id":"m-1","name":"a.txt","size":3,"mime":"text/plain","sha256":"abc"}}`},
		{"v2 recall", 5, &proto.SendMsg{}, `{"conv_id":7,"client_msg_id":"c-3","body":"","kind":"recall","ref_seq":1}`},
		{"v3 sealed", 5, &proto.SendMsg{}, `{"conv_id":7,"client_msg_id":"c-4","body":"","sealed":"AAH/"}`},
		{"timestamp", 7, &proto.Message{}, `{"conv_id":7,"seq":1,"server_msg_id":"s-1","sender":"alice","sender_device":"phone","body":"hello","ts":1762230000123}`},
		{"recalled original", 7, &proto.Message{}, `{"conv_id":7,"seq":1,"server_msg_id":"s-1","sender":"alice","sender_device":"phone","body":"","ts":1762230000123,"recalled":true}`},
		{"sync receipts", 10, &proto.SyncResultMsg{}, `{"conv_id":7,"from_seq":1,"messages":[],"receipts":[{"conv_id":7,"user":"bob","delivered_seq":3,"read_seq":2}]}`},
		{"sync more", 10, &proto.SyncResultMsg{}, `{"conv_id":7,"from_seq":1,"messages":null,"more":true}`},
		{"send error ref", 13, &proto.ErrorMsg{}, `{"code":"out_of_order","ref":"c-4","message":"retry","expect":3,"conv_id":7,"retry_after_ms":50}`},
		{"sync error no ref", 13, &proto.ErrorMsg{}, `{"code":"retry","conv_id":7}`},
		{"receipt", 15, &proto.ReceiptMsg{}, `{"conv_id":7,"user":"bob","delivered_seq":3,"read_seq":2}`},
		// v4 (RF-1): frame ops and observation events, with the harness field names (contract.ts) and
		// ids, seqs and revisions as decimal strings. No frame is null, not an absent field.
		{"frame select", 16, &proto.FrameOpMsg{}, `{"op_id":"d1:a","conversation_id":"7","message_seq":"3","frame_asset_id":"r-1","base_revision":"0"}`},
		{"frame remove", 17, &proto.FrameOpMsg{}, `{"op_id":"d1:b","conversation_id":"7","message_seq":"3","base_revision":"1"}`},
		{"frame ack", 18, &proto.FrameAckMsg{}, `{"op_id":"d1:a","outcome":"APPLIED","conversation_id":"7","message_seq":"3","event_seq":"12","frame_asset_id":"r-1","frame_revision":"1"}`},
		{"frame ack removed", 18, &proto.FrameAckMsg{}, `{"op_id":"d1:b","outcome":"APPLIED","conversation_id":"7","message_seq":"3","event_seq":"13","frame_asset_id":null,"frame_revision":"2"}`},
		{"frame reject current", 19, &proto.FrameRejectMsg{}, `{"op_id":"d1:c","code":"FORBIDDEN","current":{"frame_asset_id":"r-1","frame_revision":"1"}}`},
		{"frame reject bare", 19, &proto.FrameRejectMsg{}, `{"op_id":"d1:d","code":"UNKNOWN_MESSAGE"}`},
		{"event", 20, &proto.EventMsg{}, `{"conversation_id":"7","event_seq":"12","kind":"frame_selected","message_seq":"3","actor_user_id":"alice","actor_device_id":"phone","op_id":"d1:a","frame_asset_id":"r-1","frame_revision":"1","is_noop":false}`},
		{"event sync", 21, &proto.EventSyncMsg{}, `{"conversation_id":"7","after_event_seq":"4","through_event_seq":"40","limit":50}`},
		{"event sync result", 22, &proto.EventSyncResultMsg{}, `{"conversation_id":"7","events":[{"conversation_id":"7","event_seq":"5","kind":"message_created","message_seq":"5","actor_user_id":"bob","actor_device_id":"laptop","op_id":"c-5","frame_asset_id":null,"frame_revision":"0","is_noop":false}],"high_water":"40","has_more":true}`},
		{"v4 message", 7, &proto.Message{}, `{"conv_id":7,"seq":3,"server_msg_id":"s-3","sender":"alice","sender_device":"phone","body":"hi","ts":1762230000123,"event_seq":12,"frame_asset_id":"r-1","frame_revision":1}`},
		{"v4 ack", 6, &proto.AckMsg{}, `{"client_msg_id":"c-1","server_msg_id":"s-1","conv_id":7,"seq":1,"ts":1762230000123,"event_seq":9}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := json.Unmarshal([]byte(tc.wire), tc.value); err != nil {
				t.Fatal(err)
			}
			var frame bytes.Buffer
			if err := proto.WriteFrame(&frame, proto.Type(tc.typ), tc.value); err != nil {
				t.Fatal(err)
			}
			want := make([]byte, 5+len(tc.wire))
			binary.BigEndian.PutUint32(want[:4], uint32(1+len(tc.wire)))
			want[4] = tc.typ
			copy(want[5:], tc.wire)
			if !bytes.Equal(frame.Bytes(), want) {
				t.Fatalf("frame = %q, want %q", frame.Bytes(), want)
			}
			typ, payload, err := proto.ReadFrame(&frame)
			if err != nil || byte(typ) != tc.typ || string(payload) != tc.wire {
				t.Fatalf("read = %v %s %v", typ, payload, err)
			}
			decoded := reflect.New(reflect.TypeOf(tc.value).Elem()).Interface()
			if err := json.Unmarshal(payload, decoded); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(decoded, tc.value) {
				t.Fatalf("round trip = %+v, want %+v", decoded, tc.value)
			}
		})
	}
	for _, sealed := range [][]byte{nil, {}} {
		value := proto.SendMsg{ConvID: 7, ClientMsgID: "c-1", Body: "hello", Sealed: sealed}
		got, err := json.Marshal(value)
		if err != nil || string(got) != `{"conv_id":7,"client_msg_id":"c-1","body":"hello"}` {
			t.Fatalf("nil/empty sealed = %s, %v", got, err)
		}
		var decoded proto.SendMsg
		if err := json.Unmarshal(got, &decoded); err != nil || decoded.Sealed != nil {
			t.Fatalf("omitted sealed decodes to %v, %v", decoded.Sealed, err)
		}
	}
}
