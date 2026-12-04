package proto_test

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"reflect"
	"testing"

	proto "github.com/huydang/backend/internal/contract/proto"
)

// These literal JSON fixtures pin field presence, numeric timestamps,
// base64 bytes and frame IDs. They are not derived from the codecs.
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
		// v6 (v1/2): SEND_BATCH (27) and ACK_BATCH (28) replace SEND and ACK; no dev_seq/inc.
		{"send batch", 27, &proto.SendBatchMsg{}, `{"conv_id":7,"items":[{"client_msg_id":"c-1","body":"hello"},{"client_msg_id":"c-2","body":"file","attachment":{"media_id":"m-1","name":"a.txt","size":3,"mime":"text/plain","sha256":"abc"}},{"client_msg_id":"c-4","body":"","sealed":"AAH/"}]}`},
		{"send batch recall", 27, &proto.SendBatchMsg{}, `{"conv_id":7,"items":[{"client_msg_id":"c-3","body":"","kind":"recall","ref_seq":1}]}`},
		{"ack batch", 28, &proto.AckBatchMsg{}, `{"conv_id":7,"items":[{"client_msg_id":"c-1","status":"ok","server_msg_id":"s-1","server_id":1,"ts":1762230000123,"pts":41,"pts_count":1},{"client_msg_id":"c-2","status":"dup","server_msg_id":"s-0","ts":1762230000100,"pts":40,"pts_count":1},{"client_msg_id":"c-4","status":"rejected","code":"id_reused"}]}`},
		{"ack batch rate limited", 28, &proto.AckBatchMsg{}, `{"conv_id":7,"status":"rate_limited","retry_after_ms":50}`},
		{"ack batch retry", 28, &proto.AckBatchMsg{}, `{"conv_id":7,"status":"retry"}`},
		{"timestamp", 7, &proto.Message{}, `{"conv_id":7,"server_id":1,"server_msg_id":"s-1","sender":"alice","sender_device":"phone","body":"hello","ts":1762230000123}`},
		{"v6 message client id", 7, &proto.Message{}, `{"conv_id":7,"client_msg_id":"c-1","server_id":1,"server_msg_id":"s-1","sender":"alice","sender_device":"phone","body":"hello","ts":1762230000123}`},
		{"recalled original", 7, &proto.Message{}, `{"conv_id":7,"server_id":1,"server_msg_id":"s-1","sender":"alice","sender_device":"phone","body":"","ts":1762230000123,"recalled":true}`},
		// v11 (reaction log): REACT (30) carries the clear hint; REACT_ACK_BATCH (31) and
		// REACT_SIGNAL (33) carry log seqs.
		{"react batch", 30, &proto.ReactBatchMsg{}, `{"conv":7,"ops":[{"client_react_id":"t-1","msg":3,"op":"add","emoji":"heart"},{"client_react_id":"t-2","msg":3,"op":"clear"},{"client_react_id":"t-3","msg":4,"op":"add","emoji":"like","effect":"big"},{"client_react_id":"t-4","msg":4,"op":"clear","emoji":"like","amount":2}]}`},
		{"react batch over budget", 30, &proto.ReactBatchMsg{}, `{"conv":7,"ops":[{"client_react_id":"t-1","msg":3,"op":"add","emoji":"heart"}],"over_budget_ms":1500}`},
		{"react ack batch", 31, &proto.ReactAckBatchMsg{}, `{"conv":7,"ids":["t-1","t-2","t-3"],"status":"OK","seqs":[{"client_react_id":"t-1","seq":112},{"client_react_id":"t-2","seq":113}],"rejected":[{"client_react_id":"t-3","code":"limit"}]}`},
		// additive optional fields (react observability): the core's commit clock, Unix ms.
		{"react ack batch with server_ts", 31, &proto.ReactAckBatchMsg{}, `{"conv":7,"ids":["t-1"],"status":"OK","server_ts":1764633600000,"seqs":[{"client_react_id":"t-1","seq":112}]}`},
		{"react ack batch with ack_enqueued_ms", 31, &proto.ReactAckBatchMsg{}, `{"conv":7,"ids":["t-1"],"status":"OK","server_ts":1764633600000,"ack_enqueued_ms":1764633600004,"seqs":[{"client_react_id":"t-1","seq":112}]}`},
		{"react ack batch rate limited", 31, &proto.ReactAckBatchMsg{}, `{"conv":7,"ids":["t-1"],"status":"RATE_LIMITED","retry_after_ms":250}`},
		{"react ack batch retry", 31, &proto.ReactAckBatchMsg{}, `{"conv":7,"ids":["t-1"],"status":"RETRY"}`},
		{"react signal", 33, &proto.ReactSignalMsg{}, `{"type":"REACT_SIGNAL","conv":7,"msgs":[{"msg":3,"seq":112,"by":"bob","effect":"big"},{"msg":4,"seq":120,"by":"carol"}]}`},
		{"react signal with commit_ms", 33, &proto.ReactSignalMsg{}, `{"type":"REACT_SIGNAL","conv":7,"msgs":[{"msg":3,"seq":112,"by":"bob","commit_ms":1764633600000}]}`},
		{"react signal with enqueued_ms and written_ms", 33, &proto.ReactSignalMsg{}, `{"type":"REACT_SIGNAL","conv":7,"msgs":[{"msg":3,"seq":112,"by":"bob","commit_ms":1764633600000}],"enqueued_ms":1764633600003,"written_ms":1764633600009}`},
		{"react op error ref", 13, &proto.ErrorMsg{}, `{"code":"rate_limited","ref":"d1:a","message":"slow down","conv_id":7,"retry_after_ms":50}`},
		{"event sync error no ref", 13, &proto.ErrorMsg{}, `{"code":"retry","conv_id":7}`},
		{"id reused", 13, &proto.ErrorMsg{}, `{"code":"id_reused","ref":"c-4"}`},
		// v7 (v1/3): READ, DELIVERED (every chat in one frame), RECEIPT with the ERD names and read_at,
		// READ_ACK (29); a read update carries my read_id and read_at.
		{"receipt", 15, &proto.ReceiptMsg{}, `{"conv_id":7,"user":"bob","delivered_id":3,"read_id":2,"read_at":1762230000123}`},
		{"read", 8, &proto.ReadMsg{}, `{"conv_id":7,"up_to":62}`},
		{"delivered", 14, &proto.DeliveredMsg{}, `{"items":[{"conv_id":7,"up_to":64},{"conv_id":9,"up_to":3}]}`},
		{"read ack", 29, &proto.ReadAckMsg{}, `{"conv_id":7,"up_to":62,"pts":104,"pts_count":1}`},
		{"read ack nothing moved", 29, &proto.ReadAckMsg{}, `{"conv_id":7,"up_to":62,"pts":0,"pts_count":0}`},
		{"msg batch read", 25, &proto.MsgBatchMsg{}, `{"updates":[{"pts":104,"pts_count":1,"kind":"read","conv_id":7,"server_id":62,"read":{"up_to":62,"read_at":1762230000123}}]}`},
		{"v4 message", 7, &proto.Message{}, `{"conv_id":7,"server_id":3,"server_msg_id":"s-3","sender":"alice","sender_device":"phone","body":"hi","ts":1762230000123}`},
		// v5 (v1/1): pushes are MSG_BATCH; SYNC_NEEDED.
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
		value := proto.SendItem{ClientMsgID: "c-1", Body: "hello", Sealed: sealed}
		got, err := json.Marshal(value)
		if err != nil || string(got) != `{"client_msg_id":"c-1","body":"hello"}` {
			t.Fatalf("nil/empty sealed = %s, %v", got, err)
		}
		var decoded proto.SendItem
		if err := json.Unmarshal(got, &decoded); err != nil || decoded.Sealed != nil {
			t.Fatalf("omitted sealed decodes to %v, %v", decoded.Sealed, err)
		}
	}
}
