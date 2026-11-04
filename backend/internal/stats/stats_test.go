package stats

import (
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
)

// msg is a normal message of conv with seq.
func msg(conv, seq int64) proto.Message { return proto.Message{ConvID: conv, Seq: seq, TS: seq * 1000} }

// TestApplySkipsRepeats (D23): a republished record (seq <= last_seq) is not counted again.
func TestApplySkipsRepeats(t *testing.T) {
	c := NewCounter()
	for _, seq := range []int64{1, 2, 2, 1, 3} {
		c.Apply(msg(1, seq))
	}
	c.Commit()
	if s, _ := c.Get(1); s.Messages != 3 || s.LastSeq != 3 {
		t.Fatalf("stat = %+v, want 3 messages, last seq 3", s)
	}
}

// TestApplyCountsRecalls (Review Focus 4): a recall row counts as a recall, not a message.
func TestApplyCountsRecalls(t *testing.T) {
	c := NewCounter()
	c.Apply(msg(1, 1))
	c.Apply(proto.Message{ConvID: 1, Seq: 2, Kind: proto.KindRecall, RefSeq: 1})
	c.Commit()
	if s, _ := c.Get(1); s.Messages != 1 || s.Recalls != 1 || s.LastSeq != 2 {
		t.Fatalf("stat = %+v", s)
	}
}

// TestDiscardUndoesTheBatch (D24): an aborted Kafka transaction must leave memory as it was,
// or the re-fetched records would be skipped as "already counted".
func TestDiscardUndoesTheBatch(t *testing.T) {
	c := NewCounter()
	c.Apply(msg(1, 1))
	c.Commit()
	c.Apply(msg(1, 2))
	c.Discard()
	if s, _ := c.Get(1); s.Messages != 1 || s.LastSeq != 1 {
		t.Fatalf("after Discard: %+v", s)
	}
	if _, changed := c.Apply(msg(1, 2)); !changed {
		t.Fatal("seq 2 skipped after its batch was discarded")
	}
}

// TestRestoreThenContinue (D25): state read back from conv.stats is where counting resumes.
func TestRestoreThenContinue(t *testing.T) {
	c := NewCounter()
	c.Restore(Stat{ConvID: 1, Messages: 50, Recalls: 1, LastSeq: 51})
	if _, changed := c.Apply(msg(1, 51)); changed {
		t.Fatal("a seq already in the restored state was counted")
	}
	c.Apply(msg(1, 52))
	c.Commit()
	if s, _ := c.Get(1); s.Messages != 51 || s.LastSeq != 52 {
		t.Fatalf("stat = %+v", s)
	}
}

// TestForgetPartition: a revoked partition's conversations are dropped; others stay.
func TestForgetPartition(t *testing.T) {
	c := NewCounter()
	c.Apply(msg(1, 1))
	c.Apply(msg(17, 1))
	c.Apply(msg(2, 1))
	c.Commit()
	c.Forget(1)
	_, has1 := c.Get(1)
	_, has17 := c.Get(17)
	_, has2 := c.Get(2)
	if has1 || has17 || !has2 {
		t.Fatalf("after Forget(1): conv1 %v conv17 %v conv2 %v", has1, has17, has2)
	}
}
