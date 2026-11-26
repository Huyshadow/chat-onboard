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
		// v5: HELLO always carries pts (0 for a new device). v1-v4 HELLOs are refused by the CS.
		{"v5 hello", 1, &proto.HelloMsg{}, `{"v":5,"user":"bob","device":"laptop","pts":0}`},
		{"v5 hello token", 1, &proto.HelloMsg{}, `{"v":5,"user":"alice","device":"phone","token":"credential","pts":42}`},
		{"v5 hello ok", 2, &proto.HelloOKMsg{}, `{"node":"cs-1","media":"http://127.0.0.1:8001","server_ts":1762230000123,"last_client_msg_id":"c-9"}`},
		{"v5 hello ok new device", 2, &proto.HelloOKMsg{}, `{"node":"cs-1","server_ts":1762230000123}`},
		{"v1 send", 5, &proto.SendMsg{}, `{"conv_id":7,"client_msg_id":"c-1","body":"hello"}`},
		{"attachment", 5, &proto.SendMsg{}, `{"conv_id":7,"client_msg_id":"c-2","body":"file","dev_seq":2,"inc":"life","attachment":{"media_id":"m-1","name":"a.txt","size":3,"mime":"text/plain","sha256":"abc"}}`},
		{"v2 recall", 5, &proto.SendMsg{}, `{"conv_id":7,"client_msg_id":"c-3","body":"","kind":"recall","ref_seq":1}`},
		{"v3 sealed", 5, &proto.SendMsg{}, `{"conv_id":7,"client_msg_id":"c-4","body":"","sealed":"AAH/"}`},
		{"timestamp", 7, &proto.Message{}, `{"conv_id":7,"server_id":1,"server_msg_id":"s-1","sender":"alice","sender_device":"phone","body":"hello","ts":1762230000123}`},
		{"recalled original", 7, &proto.Message{}, `{"conv_id":7,"server_id":1,"server_msg_id":"s-1","sender":"alice","sender_device":"phone","body":"","ts":1762230000123,"recalled":true}`},
		{"send error ref", 13, &proto.ErrorMsg{}, `{"code":"out_of_order","ref":"c-4","message":"retry","expect":3,"conv_id":7,"retry_after_ms":50}`},
		{"event sync error no ref", 13, &proto.ErrorMsg{}, `{"code":"retry","conv_id":7}`},
		{"id reused", 13, &proto.ErrorMsg{}, `{"code":"id_reused","ref":"c-4"}`},
		{"receipt", 15, &proto.ReceiptMsg{}, `{"conv_id":7,"user":"bob","delivered_seq":3,"read_seq":2}`},
		// v4 (MR-1): react ops and observation events, with the harness field names (contract.ts) and
		// ids, seqs, counts and revisions as decimal strings. No react is null, not an absent field.
		{"react add", 16, &proto.ReactOpMsg{}, `{"op_id":"d1:a","conversation_id":"7","message_seq":"3","react_id":"r-1","delta":"5"}`},
		{"react clear", 17, &proto.ReactOpMsg{}, `{"op_id":"d1:b","conversation_id":"7","message_seq":"3"}`},
		{"react ack", 18, &proto.ReactAckMsg{}, `{"op_id":"d1:a","outcome":"APPLIED","conversation_id":"7","message_seq":"3","event_seq":"12","react_key":"heart","count":"7","revision":"9"}`},
		{"react ack cleared", 18, &proto.ReactAckMsg{}, `{"op_id":"d1:b","outcome":"APPLIED","conversation_id":"7","message_seq":"3","event_seq":"13","react_key":null,"count":"0","revision":"11"}`},
		{"react reject", 19, &proto.ReactRejectMsg{}, `{"op_id":"d1:d","code":"UNKNOWN_MESSAGE"}`},
		{"event", 20, &proto.EventMsg{}, `{"conversation_id":"7","event_seq":"12","kind":"reaction_added","message_seq":"3","actor_user_id":"alice","actor_device_id":"phone","op_id":"d1:a","react_key":"heart","count":"7","revision":"9","is_noop":false}`},
		{"event sync", 21, &proto.EventSyncMsg{}, `{"conversation_id":"7","after_event_seq":"4","through_event_seq":"40","limit":50}`},
		{"event sync result", 22, &proto.EventSyncResultMsg{}, `{"conversation_id":"7","events":[{"conversation_id":"7","event_seq":"5","kind":"message_created","message_seq":"5","actor_user_id":"bob","actor_device_id":"laptop","op_id":"c-5","react_key":null,"count":"0","revision":"0","is_noop":false}],"high_water":"40","has_more":true}`},
		{"event sync result pruned", 22, &proto.EventSyncResultMsg{}, `{"conversation_id":"7","events":[],"high_water":"40","pruned_through":"39"}`},
		{"v4 message", 7, &proto.Message{}, `{"conv_id":7,"server_id":3,"server_msg_id":"s-3","sender":"alice","sender_device":"phone","body":"hi","ts":1762230000123,"event_seq":12,"reactions":[{"user_id":"alice","react_key":"heart","count":"2"}],"reaction_revision":"9"}`},
		{"v4 ack", 6, &proto.AckMsg{}, `{"client_msg_id":"c-1","server_msg_id":"s-1","conv_id":7,"server_id":1,"ts":1762230000123,"event_seq":9}`},
		// v5 (v1/1): the ACK carries the sender's own update; pushes are MSG_BATCH; SYNC_NEEDED.
		{"v5 ack", 6, &proto.AckMsg{}, `{"client_msg_id":"c-1","server_msg_id":"s-1","conv_id":7,"server_id":1,"ts":1762230000123,"event_seq":9,"pts":41,"pts_count":1}`},
		{"msg batch", 25, &proto.MsgBatchMsg{}, `{"updates":[{"pts":41,"pts_count":1,"kind":"message","conv_id":7,"server_id":3,"message":{"conv_id":7,"server_id":3,"server_msg_id":"s-3","sender":"alice","sender_device":"phone","body":"hi","ts":1762230000123}},{"pts":42,"pts_count":1,"kind":"recall","conv_id":7,"server_id":4,"message":{"conv_id":7,"server_id":4,"server_msg_id":"s-4","sender":"alice","sender_device":"phone","body":"","ts":1762230000124,"kind":"recall","ref_seq":3}}]}`},
		{"sync needed", 26, &proto.SyncNeededMsg{}, `{"pts":45}`},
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
