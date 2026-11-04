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
