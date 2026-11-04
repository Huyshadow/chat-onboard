package bus

import (
	"errors"
	"math"
	"reflect"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/twmb/franz-go/pkg/kgo"
)

// TestKeyRoundTrip: the key is conv_id as 8 big-endian bytes (D3). Anything else is refused.
func TestKeyRoundTrip(t *testing.T) {
	for _, conv := range []int64{1, 17, 1 << 40, math.MaxInt64} {
		k := Key(conv)
		got, err := ConvOf(k)
		if len(k) != 8 || err != nil || got != conv {
			t.Fatalf("Key(%d) = %x → %d, %v", conv, k, got, err)
		}
	}
	if _, err := ConvOf([]byte("1")); err == nil {
		t.Fatal("a 1-byte key must be refused")
	}
}

// TestRecordPartitionAndHeaders: the record goes to partition conv%16 of the prefixed topic,
// with the type and version headers (D2, D4).
func TestRecordPartitionAndHeaders(t *testing.T) {
	r, err := Record(Topics{Prefix: "x."}, proto.Message{ConvID: 17, Seq: 3, Body: "hi"})
	if err != nil {
		t.Fatal(err)
	}
	if r.Topic != "x.msg.committed" || r.Partition != 1 {
		t.Fatalf("topic %q partition %d, want x.msg.committed / 1", r.Topic, r.Partition)
	}
	if Header(r, HeaderType) != TypeCommitted || Header(r, HeaderVersion) != Version {
		t.Fatalf("headers = %+v", r.Headers)
	}
}

// TestDecodeRoundTripKeepsEveryField (Review Focus 4): attachments and recall fields survive
// the trip through Kafka unchanged.
func TestDecodeRoundTripKeepsEveryField(t *testing.T) {
	in := proto.Message{ConvID: 2, Seq: 9, ServerMsgID: "0192f0a0-0000-7000-8000-000000000001",
		Sender: "alice", SenderDevice: "phone", TS: 1700000000000,
		Attachment: &proto.Attachment{MediaID: "m-1", Name: "a.mp4", Size: 10, Mime: "video/mp4", SHA256: "ab"},
		Kind:       proto.KindRecall, RefSeq: 7, Recalled: true}
	r, err := Record(Topics{}, in)
	if err != nil {
		t.Fatal(err)
	}
	out, err := Decode(r)
	if err != nil || !reflect.DeepEqual(in, out) {
		t.Fatalf("round trip: %+v, %v; want %+v", out, err, in)
	}
}

// TestDecodePoison: every way a record can be unreadable is a *PoisonError, which the
// delivery consumer sends to the DLQ instead of retrying forever (D22).
func TestDecodePoison(t *testing.T) {
	cases := map[string]func(r *kgo.Record){
		"unknown version":        func(r *kgo.Record) { r.Headers = []kgo.RecordHeader{{Key: HeaderVersion, Value: []byte("2")}} },
		"bad json":               func(r *kgo.Record) { r.Value = []byte("{") },
		"short key":              func(r *kgo.Record) { r.Key = []byte{1} },
		"key and value disagree": func(r *kgo.Record) { r.Key = Key(3) },
		"no seq":                 func(r *kgo.Record) { r.Value = []byte(`{"conv_id":2}`) },
	}
	for name, breakIt := range cases {
		r, err := Record(Topics{}, proto.Message{ConvID: 2, Seq: 1})
		if err != nil {
			t.Fatal(err)
		}
		breakIt(r)
		var poison *PoisonError
		if _, err := Decode(r); !errors.As(err, &poison) {
			t.Errorf("%s: err = %v, want *PoisonError", name, err)
		}
	}
}
