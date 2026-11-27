package chat

import (
	"encoding/json"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
	"reflect"
	"testing"
)

// Literal legacy JSON must survive both boundary directions, including zero and
// absent fields. A missing mapped field must not silently become its zero value.
func TestMessageMappingPreservesLegacyFields(t *testing.T) {
	for _, fixture := range []string{
		`{"conv_id":7,"server_id":1,"server_msg_id":"s-1","sender":"alice","sender_device":"phone","body":"hello","ts":1762230000123}`,
		`{"conv_id":7,"server_id":1,"server_msg_id":"s-1","sender":"alice","sender_device":"phone","body":"","ts":1762230000123,"recalled":true}`,
		`{"conv_id":7,"server_id":2,"server_msg_id":"s-2","sender":"alice","sender_device":"phone","body":"","ts":1762230000124,"kind":"recall","ref_seq":1}`,
		`{"conv_id":7,"server_id":3,"server_msg_id":"s-3","sender":"alice","sender_device":"phone","body":"","ts":1762230000125,"attachment":{"media_id":"m-1","name":"a.txt","size":3,"mime":"text/plain","sha256":"abc"},"sealed":"AAH/"}`,
	} {
		var wire proto.Message
		if err := json.Unmarshal([]byte(fixture), &wire); err != nil {
			t.Fatal(err)
		}
		domain := MessageToDomain(wire)
		if domain.ConvID != wire.ConvID || domain.ServerID != wire.ServerID || domain.TS != wire.TS || !reflect.DeepEqual(domain.Sealed, wire.Sealed) || (domain.Attachment == nil) != (wire.Attachment == nil) {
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

func TestSendItemMappingRoundTrip(t *testing.T) {
	in := []proto.SendItem{{ClientMsgID: "id", Body: "", Attachment: &proto.Attachment{MediaID: "m", Name: "n", Size: 3, Mime: "x", SHA256: "hash"}, Kind: "recall", RefSeq: 1, Sealed: []byte{0, 1, 255}},
		{ClientMsgID: "plain", Body: "hi"}}
	if out := itemsToContract(itemsToDomain(in)); !reflect.DeepEqual(in, out) {
		t.Fatalf("roundtrip = %+v want %+v", out, in)
	}
}

// TestMessageMappingRoundTrip: wire → domain → wire must give back exactly what went in, for
// every field the legacy code distinguished: a missing versus a set attachment, nil versus empty
// Sealed, the empty Kind of a normal message, and the millisecond TS.
func TestMessageMappingRoundTrip(t *testing.T) {
	att := &proto.Attachment{MediaID: "m-1", Name: "a.txt", Size: 3, Mime: "text/plain", SHA256: "abc"}
	for name, in := range map[string]proto.Message{
		"plain, no attachment, nil sealed": {ConvID: 7, ServerID: 1, ServerMsgID: "s-1", Sender: "alice", SenderDevice: "phone", Body: "hi", TS: 1762230000123},
		"attachment set":                   {ConvID: 7, ServerID: 2, ServerMsgID: "s-2", Sender: "alice", SenderDevice: "phone", TS: 1762230000124, Attachment: att},
		"sealed empty, not nil":            {ConvID: 7, ServerID: 3, ServerMsgID: "s-3", Sender: "alice", SenderDevice: "phone", TS: 1762230000125, Sealed: []byte{}},
		"sealed bytes":                     {ConvID: 7, ServerID: 4, ServerMsgID: "s-4", Sender: "alice", SenderDevice: "phone", TS: 1762230000126, Sealed: []byte{0, 1, 255}},
		"recall":                           {ConvID: 7, ServerID: 5, ServerMsgID: "s-5", Sender: "alice", SenderDevice: "phone", TS: 1762230000127, Kind: "recall", RefSeq: 1},
		"recalled original":                {ConvID: 7, ServerID: 1, ServerMsgID: "s-1", Sender: "alice", SenderDevice: "phone", TS: 1762230000123, Recalled: true},
	} {
		t.Run(name, func(t *testing.T) {
			if out := MessageToContract(MessageToDomain(in)); !reflect.DeepEqual(in, out) {
				t.Fatalf("wire→domain→wire = %#v, want %#v", out, in)
			}
		})
	}
	dom := chat.Message{ConvID: 7, ServerID: 1, ServerMsgID: "s-1", Sender: "alice", SenderDevice: "phone", Body: "x", TS: 1762230000123,
		Attachment: &chat.Attachment{MediaID: "m", Name: "n", Size: 1, Mime: "x", SHA256: "h"}, Sealed: []byte{}}
	if out := MessageToDomain(MessageToContract(dom)); !reflect.DeepEqual(dom, out) {
		t.Fatalf("domain→wire→domain = %#v, want %#v", out, dom)
	}
}
