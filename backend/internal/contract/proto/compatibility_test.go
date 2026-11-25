package proto_test

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"reflect"
	"testing"

	proto "github.com/huydang/backend/internal/contract/proto"
)

// These literal v5 JSON fixtures pin field names, presence, plain-number ids and base64 bytes on
// the wire DeskFlow parses. They are written by hand, not derived from the codecs.
func TestContractRoundTripV5(t *testing.T) {
	cases := []struct {
		name  string
		typ   byte
		value any
		wire  string
	}{
		{"hello", 1, &proto.HelloMsg{}, `{"v":5,"user":"alice","device":"phone","token":"credential"}`},
		{"send batch", 25, &proto.SendBatchMsg{}, `{"conv_id":7,"msgs":[{"client_msg_id":"c-1","body":"hello"},{"client_msg_id":"c-2","attachment":{"media_id":"m-1","name":"a.txt","size":3,"mime":"text/plain","sha256":"abc"}}]}`},
		{"send recall", 25, &proto.SendBatchMsg{}, `{"conv_id":7,"msgs":[{"client_msg_id":"c-3","kind":"recall","ref_server_id":9007199254740991}]}`},
		{"send sealed", 25, &proto.SendBatchMsg{}, `{"conv_id":7,"msgs":[{"client_msg_id":"c-4","sealed":"AAH/"}]}`},
		{"ack batch", 26, &proto.AckBatchMsg{}, `{"conv_id":7,"results":[{"client_msg_id":"c-1","status":"OK","server_id":4512,"ts":1762230000123},{"client_msg_id":"c-2","status":"DUP","server_id":4400,"ts":1762230000100},{"client_msg_id":"c-3","status":"REJECTED","code":"not_allowed"},{"client_msg_id":"c-4","status":"RATE_LIMITED","retry_after_ms":1500}]}`},
		{"push msg", 27, &proto.QueueEntry{}, `{"action_id":12,"kind":"msg","conv_id":7,"server_id":4512,"msg":{"conv_id":7,"server_id":4512,"client_msg_id":"c-1","sender":"alice","sender_device":"phone","body":"hello","ts":1762230000123}}`},
		{"push react", 27, &proto.QueueEntry{}, `{"action_id":13,"kind":"react","conv_id":7,"server_id":4512,"rev":9,"react":{"user_id":"bob","device_id":"pc","react_key":"heart","op":"add","count":2,"client_react_id":"r-1"}}`},
		{"push recalled", 27, &proto.QueueEntry{}, `{"action_id":14,"kind":"msg","conv_id":7,"server_id":4600,"msg":{"conv_id":7,"server_id":4600,"client_msg_id":"c-9","sender":"alice","sender_device":"phone","body":"","ts":1762230000999,"kind":"recall","ref_server_id":4512}}`},
		{"verify", 28, &proto.VerifyMsg{}, `{"ranges":[[3,4],[9,9]]}`},
		{"push miss", 29, &proto.PushMissMsg{}, `{"entries":[{"action_id":3,"kind":"msg","conv_id":7,"server_id":4000}]}`},
		{"sync needed", 30, &proto.SyncNeededMsg{}, `{}`},
		{"sync batch", 33, &proto.SyncBatchMsg{}, `{"conv_id":7,"before_server_id":4512,"limit":50}`},
		{"sync batch result", 34, &proto.SyncBatchResultMsg{}, `{"conv_id":7,"messages":[{"conv_id":7,"server_id":4000,"client_msg_id":"c-0","sender":"bob","sender_device":"pc","body":"","ts":1762230000000,"recalled":true,"reactions":[{"user_id":"alice","react_key":"heart","count":2}],"reaction_revision":9}],"has_more":true,"receipts":[{"conv_id":7,"user":"bob","delivered_id":4512,"read_id":4000}]}`},
		{"delivered batch", 35, &proto.DeliveredBatchMsg{}, `{"items":[{"conv_id":7,"up_to_id":4512}]}`},
		{"read", 8, &proto.ReadMsg{}, `{"conv_id":7,"up_to_id":4512}`},
		{"receipt", 15, &proto.ReceiptMsg{}, `{"conv_id":7,"user":"bob","delivered_id":4512,"read_id":4000}`},
		{"pong", 4, &proto.PongMsg{}, `{"last_action_id":12}`},
		{"inbox result", 12, &proto.InboxResultMsg{}, `{"items":[{"conv_id":7,"last_server_id":4512,"read_id":4000,"unread":3}]}`},
		{"error", 13, &proto.ErrorMsg{}, `{"code":"rate_limited","message":"slow down","conv_id":7,"retry_after_ms":50}`},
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
}
