package bus

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/twmb/franz-go/pkg/kgo"
)

// rec builds a msg.committed record for (conv, seq) at offset.
func rec(t *testing.T, conv, seq, offset int64) *kgo.Record {
	t.Helper()
	r, err := Record(Topics{}, proto.Message{ConvID: conv, Seq: seq})
	if err != nil {
		t.Fatal(err)
	}
	r.Offset = offset
	return r
}

// testHandler builds a handler whose sleeps are recorded instead of waited.
func testHandler(fan *fakeFan, members *fakeMembers, dlq *fakeDLQ) (*handler, *[]time.Duration) {
	h := newHandler(fan, members, dlq)
	var slept []time.Duration
	h.sleep = func(_ context.Context, d time.Duration) { slept = append(slept, d) }
	return h, &slept
}

// TestHandleSkipsRepeats (D20): a relay republish (seq already delivered) is skipped.
func TestHandleSkipsRepeats(t *testing.T) {
	fan := &fakeFan{}
	members := &fakeMembers{}
	members.set(1, "alice", "bob")
	h, _ := testHandler(fan, members, &fakeDLQ{})
	for i, seq := range []int64{1, 2, 1, 2, 3} {
		if err := h.handle(context.Background(), rec(t, 1, seq, int64(i))); err != nil {
			t.Fatal(err)
		}
	}
	if got := fmt.Sprint(fan.seqs(1)); got != "[1 2 3]" {
		t.Fatalf("delivered %s, want [1 2 3]", got)
	}
}

// TestOutageRetriesSameRecord (D21): Redis down is an outage: retry the same record with
// backoff, never the DLQ.
func TestOutageRetriesSameRecord(t *testing.T) {
	down := errors.New("redis: connection refused")
	fan := &fakeFan{fail: []error{down, down}}
	members := &fakeMembers{}
	members.set(1, "alice")
	dlq := &fakeDLQ{}
	h, slept := testHandler(fan, members, dlq)
	if err := h.handle(context.Background(), rec(t, 1, 1, 0)); err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(fan.seqs(1)) != "[1]" || fmt.Sprint(*slept) != "[1s 2s]" || len(dlq.reasons) != 0 {
		t.Fatalf("delivered %v, slept %v, dlq %v", fan.seqs(1), *slept, dlq.reasons)
	}
}

// TestMembersErrorIsOutage: Postgres down while looking up members is an outage too.
func TestMembersErrorIsOutage(t *testing.T) {
	fan := &fakeFan{}
	members := &fakeMembers{fail: []error{errors.New("pg down")}}
	members.set(1, "alice")
	dlq := &fakeDLQ{}
	h, _ := testHandler(fan, members, dlq)
	h.handle(context.Background(), rec(t, 1, 1, 0))
	if fmt.Sprint(fan.seqs(1)) != "[1]" || len(dlq.reasons) != 0 {
		t.Fatalf("delivered %v, dlq %v; want a retry, not the DLQ", fan.seqs(1), dlq.reasons)
	}
}

// TestPoisonGoesToDLQ (D22): unreadable records and conversations with no members are parked
// in the DLQ and the handler moves on; Deliver is never called for them.
func TestPoisonGoesToDLQ(t *testing.T) {
	fan := &fakeFan{}
	members := &fakeMembers{}
	dlq := &fakeDLQ{}
	h, _ := testHandler(fan, members, dlq)
	badJSON := rec(t, 1, 1, 0)
	badJSON.Value = []byte("{")
	for _, r := range []*kgo.Record{badJSON, rec(t, 17, 1, 1)} {
		if err := h.handle(context.Background(), r); err != nil {
			t.Fatal(err)
		}
	}
	if len(dlq.reasons) != 2 || !strings.Contains(dlq.reasons[1], "no members") || len(fan.seqs(17)) != 0 {
		t.Fatalf("dlq %v, delivered %v", dlq.reasons, fan.seqs(17))
	}
}

// TestHandleStopsOnCancel: while retrying an outage, a revoke (ctx cancelled) makes handle
// return the error, so the caller does NOT mark the record and the next owner retries it.
func TestHandleStopsOnCancel(t *testing.T) {
	down := errors.New("down")
	fan := &fakeFan{fail: []error{down, down, down}}
	members := &fakeMembers{}
	members.set(1, "alice")
	h := newHandler(fan, members, &fakeDLQ{})
	ctx, cancel := context.WithCancel(context.Background())
	h.sleep = func(context.Context, time.Duration) { cancel() }
	if err := h.handle(ctx, rec(t, 1, 1, 0)); err == nil {
		t.Fatal("handle returned nil after ctx ended; the record would be marked as done")
	}
}

// TestDeadLetterHeaders (D22): the DLQ copy keeps key and value and says where it came from.
// A record redriven and poisoned again counts attempts 2.
func TestDeadLetterHeaders(t *testing.T) {
	tp := Topics{Prefix: "x."}
	src := rec(t, 17, 1, 42)
	src.Partition = 1
	dead := DeadLetter(tp, src, "conversation 17 has no members")
	if dead.Topic != "x.msg.committed.dlq" || dead.Partition != 0 || string(dead.Key) != string(src.Key) {
		t.Fatalf("dead letter = %+v", dead)
	}
	for k, want := range map[string]string{HeaderError: "conversation 17 has no members",
		HeaderSrcPartition: "1", HeaderSrcOffset: "42", HeaderAttempts: "1", HeaderVersion: Version} {
		if got := Header(dead, k); got != want {
			t.Errorf("header %s = %q, want %q", k, got, want)
		}
	}
	back, err := Redriven(tp, dead)
	if err != nil {
		t.Fatal(err)
	}
	if back.Topic != "x.msg.committed" || back.Partition != 1 || Header(back, HeaderError) != "" || Header(back, HeaderAttempts) != "1" {
		t.Fatalf("redriven = %+v", back)
	}
	back.Offset = 7
	if again := DeadLetter(tp, back, "still bad"); Header(again, HeaderAttempts) != "2" {
		t.Fatalf("attempts after a second failure = %q, want 2", Header(again, HeaderAttempts))
	}
}
