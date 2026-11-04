// Package bus is the Kafka event bus of ZL-M5 (artifact edge ⑧, topic msg.committed).
//
// Postgres stays the source of truth. Kafka only replaces the hop between "committed" and
// "delivered": the outbox pump publishes committed rows, and consumers (delivery, the counter,
// replay) read them. Anything Kafka loses can be rebuilt from the outbox and SYNC.
package bus

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/sequencer"
	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kgo"
)

// Partitions is fixed at the sequencer's partition count, so Kafka partition p IS sequencer
// partition p and one conversation always lives in one partition (D1). Changing it breaks
// per-conversation order.
const Partitions = sequencer.Partitions

// Consumer group names (before the prefix).
const (
	GroupDelivery = "zalo-delivery"
	GroupStats    = "zalo-stats"
	GroupRedrive  = "zalo-dlq-redrive"
)

// Record headers. Headers describe the record; the value is the payload (D4). v lets a consumer
// refuse a format it doesn't know instead of misreading it.
const (
	HeaderType    = "type"
	HeaderVersion = "v"
	TypeCommitted = "msg.committed"
	Version       = "1"

	// Added by the delivery consumer when it parks a record in the DLQ (D22).
	HeaderError        = "error"
	HeaderSrcPartition = "src.partition"
	HeaderSrcOffset    = "src.offset"
	HeaderAttempts     = "attempts"
)

// Topics names every topic, group and transactional id. Prefix is "" for the demo and
// "test.<n>." in tests, so a test never reads or writes demo data.
type Topics struct{ Prefix string }

// Committed is the main topic: every committed message, recalls included.
func (t Topics) Committed() string { return t.Prefix + "msg.committed" }

// DLQ holds records the delivery consumer gave up on.
func (t Topics) DLQ() string { return t.Prefix + "msg.committed.dlq" }

// Stats is the compacted topic with the latest counts per conversation.
func (t Topics) Stats() string { return t.Prefix + "conv.stats" }

// DrillISR3 exists only for drill 2: min.insync.replicas=3, so one dead broker refuses writes.
func (t Topics) DrillISR3() string { return t.Prefix + "drill.isr3" }

// Name prefixes a group or transactional id the same way as the topics.
func (t Topics) Name(s string) string { return t.Prefix + s }

// Groups lists every consumer group under this prefix. Tests delete them when they end, so
// their groups don't pile up on the demo cluster.
func (t Topics) Groups() []string {
	return []string{t.Name(GroupDelivery), t.Name(GroupStats), t.Name(GroupRedrive)}
}

// Key encodes conv_id as 8 big-endian bytes: fixed width, nothing to parse (D3). A record typed
// into kafka-ui uses a text key and Kafka's murmur2 hash, so it lands in a different partition.
func Key(conv int64) []byte {
	b := make([]byte, 8)
	binary.BigEndian.PutUint64(b, uint64(conv))
	return b
}

// ConvOf decodes a Key. Any other length is a record this code didn't write.
func ConvOf(key []byte) (int64, error) {
	if len(key) != 8 {
		return 0, fmt.Errorf("bus: key is %d bytes, want 8", len(key))
	}
	return int64(binary.BigEndian.Uint64(key)), nil
}

// Record builds the msg.committed record for m. The partition is set here, not hashed by the
// client: the pump for partition p already knows p (D2), so there's no hash to keep in sync.
func Record(t Topics, m proto.Message) (*kgo.Record, error) {
	value, err := json.Marshal(m)
	if err != nil {
		return nil, err
	}
	return &kgo.Record{
		Topic:     t.Committed(),
		Partition: int32(sequencer.PartitionOf(m.ConvID)),
		Key:       Key(m.ConvID),
		Value:     value,
		Headers: []kgo.RecordHeader{
			{Key: HeaderType, Value: []byte(TypeCommitted)},
			{Key: HeaderVersion, Value: []byte(Version)},
		},
	}, nil
}

// Header returns the value of the first header named key, or "".
func Header(r *kgo.Record, key string) string {
	for _, h := range r.Headers {
		if h.Key == key {
			return string(h.Value)
		}
	}
	return ""
}

// PoisonError means the record can never be processed as it is: retrying it would block its
// partition forever, so the consumer parks it in the DLQ instead (D22).
type PoisonError struct{ Reason string }

// Error makes PoisonError an error.
func (e *PoisonError) Error() string { return "poison record: " + e.Reason }

// Decode turns a msg.committed record back into the Message. Every failure is a *PoisonError,
// because no retry can fix bytes that are already in the log.
func Decode(r *kgo.Record) (proto.Message, error) {
	if v := Header(r, HeaderVersion); v != Version {
		return proto.Message{}, &PoisonError{Reason: fmt.Sprintf("unknown format v=%q", v)}
	}
	conv, err := ConvOf(r.Key)
	if err != nil {
		return proto.Message{}, &PoisonError{Reason: err.Error()}
	}
	var m proto.Message
	if err := json.Unmarshal(r.Value, &m); err != nil {
		return proto.Message{}, &PoisonError{Reason: "bad json: " + err.Error()}
	}
	if m.ConvID != conv || m.Seq <= 0 {
		return proto.Message{}, &PoisonError{Reason: fmt.Sprintf("key says conv %d, value says conv %d seq %d", conv, m.ConvID, m.Seq)}
	}
	return m, nil
}

// topicSpec is one topic Init creates.
type topicSpec struct {
	name       string
	partitions int32
	configs    map[string]*string
}

// specs lists the four topics from the spec's topic table.
func specs(t Topics) []topicSpec {
	s := kadm.StringPtr
	return []topicSpec{
		{t.Committed(), Partitions, map[string]*string{"cleanup.policy": s("delete"), "retention.ms": s("604800000")}},
		{t.DLQ(), 1, map[string]*string{"cleanup.policy": s("delete"), "retention.ms": s("2592000000")}},
		{t.Stats(), Partitions, map[string]*string{"cleanup.policy": s("compact"), "segment.ms": s("60000"),
			"min.cleanable.dirty.ratio": s("0.01"), "delete.retention.ms": s("60000")}},
		{t.DrillISR3(), 1, map[string]*string{"cleanup.policy": s("delete"), "retention.ms": s("3600000"),
			"min.insync.replicas": s("3")}},
	}
}

// Init creates the topics through the admin API. It is idempotent: an existing topic is left
// alone. It then checks partition counts, because a topic someone created by hand with 4
// partitions would silently break the "Kafka p = sequencer p" rule.
func Init(ctx context.Context, adm *kadm.Client, t Topics) error {
	for _, s := range specs(t) {
		resp, err := adm.CreateTopic(ctx, s.partitions, -1, s.configs, s.name) // -1 = broker default RF (3)
		if err == nil {
			err = resp.Err
		}
		if err != nil && !errors.Is(err, kerr.TopicAlreadyExists) {
			return fmt.Errorf("create %s: %w", s.name, err)
		}
	}
	return waitForTopics(ctx, adm, t)
}

// topicWait bounds waitForTopics. It used to be 50 tries 100ms apart (~5s), and the e2e suite
// found that too short: on a laptop whose three brokers were busy, a broker applied a new topic's
// metadata ~10s after CreateTopic returned, so `zalo kafka init` failed on topics that existed.
const topicWait = 30 * time.Second

// waitForTopics runs checkPartitions, retrying while a just-created topic hasn't reached every
// broker's metadata yet (UNKNOWN_TOPIC_OR_PARTITION), which takes a moment after CreateTopic.
func waitForTopics(ctx context.Context, adm *kadm.Client, t Topics) error {
	deadline := time.Now().Add(topicWait)
	for {
		err := checkPartitions(ctx, adm, t)
		if !errors.Is(err, kerr.UnknownTopicOrPartition) || time.Now().After(deadline) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// checkPartitions fails if any topic exists with the wrong number of partitions.
func checkPartitions(ctx context.Context, adm *kadm.Client, t Topics) error {
	list := specs(t)
	names := make([]string, len(list))
	for i, s := range list {
		names[i] = s.name
	}
	details, err := adm.ListTopics(ctx, names...)
	if err != nil {
		return err
	}
	for _, s := range list {
		d := details[s.name]
		if d.Err != nil {
			return fmt.Errorf("topic %s: %w", s.name, d.Err)
		}
		if got := int32(len(d.Partitions)); got != s.partitions {
			return fmt.Errorf("topic %s has %d partitions, want %d: delete it and rerun `zalo kafka init`", s.name, got, s.partitions)
		}
	}
	return nil
}
