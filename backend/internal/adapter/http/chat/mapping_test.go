package chat

import (
	"encoding/json"
	"github.com/huydang/backend/internal/contract/proto"
	"reflect"
	"testing"
)

// Literal legacy JSON must survive both boundary directions, including zero and
// absent fields. A missing mapped field must not silently become its zero value.
func TestMessageMappingPreservesLegacyFields(t *testing.T) {
	for _, fixture := range []string{
		`{"conv_id":7,"seq":1,"server_msg_id":"s-1","sender":"alice","sender_device":"phone","body":"hello","ts":1762230000123}`,
		`{"conv_id":7,"seq":1,"server_msg_id":"s-1","sender":"alice","sender_device":"phone","body":"","ts":1762230000123,"recalled":true}`,
		`{"conv_id":7,"seq":2,"server_msg_id":"s-2","sender":"alice","sender_device":"phone","body":"","ts":1762230000124,"kind":"recall","ref_seq":1}`,
		`{"conv_id":7,"seq":3,"server_msg_id":"s-3","sender":"alice","sender_device":"phone","body":"","ts":1762230000125,"attachment":{"media_id":"m-1","name":"a.txt","size":3,"mime":"text/plain","sha256":"abc"},"sealed":"AAH/"}`,
	} {
		var wire proto.Message
		if err := json.Unmarshal([]byte(fixture), &wire); err != nil {
			t.Fatal(err)
		}
		domain := MessageToDomain(wire)
		if domain.ConvID != wire.ConvID || domain.Seq != wire.Seq || domain.TS != wire.TS || !reflect.DeepEqual(domain.Sealed, wire.Sealed) || (domain.Attachment == nil) != (wire.Attachment == nil) {
			t.Fatalf("mapping lost fields: %+v", domain)
		}
		back := MessageToContract(domain)
		got, err := json.Marshal(back)
		if err != nil || string(got) != fixture {
			t.Fatalf("roundtrip=%s %v want %s", got, err, fixture)
		}
	}
	for _, sealed := range [][]byte{nil, {}} {
		in := proto.Message{Sealed: sealed}
		out := MessageToContract(MessageToDomain(in))
		if !reflect.DeepEqual(out.Sealed, sealed) {
			t.Fatalf("sealed nil/empty changed: %#v -> %#v", sealed, out.Sealed)
		}
	}
}

func TestSendMappingPreservesLegacyFields(t *testing.T) {
	in := proto.SendMsg{ConvID: 7, ClientMsgID: "id", Body: "", DevSeq: 2, Inc: "life", Attachment: &proto.Attachment{MediaID: "m", Name: "n", Size: 3, Mime: "x", SHA256: "hash"}, Kind: "recall", RefSeq: 1, Sealed: []byte{0, 1, 255}}
	if out := SendToContract(SendToDomain(in)); !reflect.DeepEqual(in, out) {
		t.Fatalf("roundtrip = %+v want %+v", out, in)
	}
}
