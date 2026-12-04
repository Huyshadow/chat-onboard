package reaction

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

// fakeStore answers ApplyMessage with canned outcomes per message and records its calls.
type fakeStore struct {
	FrameStore
	priors   map[string]reaction.Prior
	outcomes map[int64]reaction.MsgOutcome
	failOn   int64 // ApplyMessage of this message fails
	members  int
	applied  []int64
	calls    int
}

func (f *fakeStore) Priors(context.Context, reaction.Actor, []string) (map[string]reaction.Prior, error) {
	f.calls++
	return f.priors, nil
}

// ApplyMessage answers each item ok with seq sid*100 + its place (1-based) unless the canned outcome
// already lists the ops.
func (f *fakeStore) ApplyMessage(_ context.Context, _ reaction.Actor, _, sid int64, items []reaction.Item) (reaction.MsgOutcome, error) {
	f.calls++
	if sid == f.failOn {
		return reaction.MsgOutcome{}, errors.New("tx failed")
	}
	f.applied = append(f.applied, sid)
	out := f.outcomes[sid]
	if out.Ops == nil {
		for i, it := range items {
			out.Ops = append(out.Ops, reaction.OpResult{ClientReactID: it.ClientReactID, Seq: sid*100 + int64(i) + 1, Status: reaction.StatusOK})
		}
	}
	return out, nil
}

func (f *fakeStore) MemberCount(context.Context, int64) (int, error) { return f.members, nil }

type signalRun struct {
	conv    int64
	members int
	except  reaction.Actor
	items   []chat.ReactSignalItem
}

type recorder struct {
	mu   sync.Mutex
	runs []signalRun
}

func (r *recorder) ScheduleReactSignal(_ context.Context, conv int64, members int, except reaction.Actor, items []chat.ReactSignalItem) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.runs = append(r.runs, signalRun{conv, members, except, items})
}

var alice = reaction.Actor{User: "alice", Device: "phone"}

func item(id string, sid int64) reaction.Item {
	return reaction.Item{ClientReactID: id, ServerID: sid, ReactKey: "like", Op: reaction.OpAdd}
}

// signalOf is the signal a store returns for a message that really changed, up to seq.
func signalOf(sid, seq int64, effect string) *chat.ReactSignalItem {
	return &chat.ReactSignalItem{Msg: sid, Seq: seq, By: "alice", Effect: effect}
}

// commitClock is the fixed core clock (Unix ms) the commit-time tests inject through Deps.Now.
const commitClock int64 = 1764633600000

// TestApplyBatchSignalsChangedMessagesOnce: one signal job per batch, one item per message that really
// changed, carrying the highest seq, the actor and the last add's effect; an unchanged message signals
// nothing. One answer per op, in the batch's order, each with its row's seq.
func TestApplyBatchSignalsChangedMessagesOnce(t *testing.T) {
	st := &fakeStore{members: 5, outcomes: map[int64]reaction.MsgOutcome{
		1: {Signal: signalOf(1, 103, reaction.EffectBig)},
		// message 2: an empty clear writes a row but changes nothing: no signal
	}}
	rec := &recorder{}
	s := NewService(Deps{Store: st, Fanout: rec, Now: func() time.Time { return time.UnixMilli(commitClock) }})
	res, err := s.ApplyBatch(context.Background(), alice, 7,
		[]reaction.Item{item("a", 1), item("b", 2), item("c", 1)}, 0)
	if err != nil || res.Status != StatusOK || len(res.Ops) != 3 {
		t.Fatalf("ApplyBatch = %+v, %v", res, err)
	}
	for i, want := range []reaction.OpResult{
		{ClientReactID: "a", Seq: 101, Status: reaction.StatusOK},
		{ClientReactID: "b", Seq: 201, Status: reaction.StatusOK},
		{ClientReactID: "c", Seq: 102, Status: reaction.StatusOK},
	} {
		if res.Ops[i] != want {
			t.Errorf("op %d = %+v, want %+v", i, res.Ops[i], want)
		}
	}
	if len(st.applied) != 2 {
		t.Fatalf("ApplyMessage called for %v, want one call per message", st.applied)
	}
	if len(rec.runs) != 1 {
		t.Fatalf("signal runs = %+v, want one", rec.runs)
	}
	run := rec.runs[0]
	want := chat.ReactSignalItem{Msg: 1, Seq: 103, By: "alice", Effect: "big", CommitMs: commitClock}
	if run.conv != 7 || run.members != 5 || run.except != alice || len(run.items) != 1 || run.items[0] != want {
		t.Fatalf("signal = %+v, want conv 7, 5 members, except alice, [%+v]", run, want)
	}
}

// TestApplyBatchOverBudgetNewIDsRateLimited: over budget and a new id: RATE_LIMITED with the wait,
// no message is touched, no signal.
func TestApplyBatchOverBudgetNewIDsRateLimited(t *testing.T) {
	st := &fakeStore{priors: map[string]reaction.Prior{}}
	rec := &recorder{}
	res, err := NewService(Deps{Store: st, Fanout: rec}).ApplyBatch(context.Background(), alice, 7, []reaction.Item{item("a", 1)}, 1500*time.Millisecond)
	if err != nil || res.Status != StatusRateLimited || res.RetryAfter != 1500*time.Millisecond || len(res.Ops) != 0 {
		t.Fatalf("result = %+v, %v", res, err)
	}
	if len(st.applied) != 0 || len(rec.runs) != 0 {
		t.Fatal("a rate limited batch wrote or signalled")
	}
}

// TestApplyBatchOverBudgetKnownIDsAnswered: every id already known (a resend): the budget does not
// matter, each op answers the seq of its stored row and nothing is signalled again.
func TestApplyBatchOverBudgetKnownIDsAnswered(t *testing.T) {
	st := &fakeStore{
		priors: map[string]reaction.Prior{"a": {Item: item("a", 1), Conv: 7, Status: reaction.StatusOK, Seq: 42, Count: 1}},
	}
	rec := &recorder{}
	res, err := NewService(Deps{Store: st, Fanout: rec}).ApplyBatch(context.Background(), alice, 7, []reaction.Item{item("a", 1)}, time.Second)
	if err != nil || res.Status != StatusOK || len(res.Ops) != 1 || res.Ops[0] != (reaction.OpResult{ClientReactID: "a", Seq: 42, Status: reaction.StatusOK, Outcome: reaction.OutcomeReplayed}) {
		t.Fatalf("result = %+v, %v; want OK with the stored seq 42", res, err)
	}
	if len(res.Replayed) != 1 || res.Replayed[0] != "a" {
		t.Fatalf("replayed = %v, want [a]", res.Replayed)
	}
	if len(st.applied) != 0 || len(rec.runs) != 0 {
		t.Fatal("a replay wrote or signalled")
	}
}

// TestApplyBatchReplayedRejectionListed: a resend of a rejected id is rejected again, from its row.
func TestApplyBatchReplayedRejectionListed(t *testing.T) {
	st := &fakeStore{priors: map[string]reaction.Prior{"a": {Item: item("a", 1), Conv: 7, Status: reaction.StatusRejected, Code: reaction.CodeLimit}}}
	res, err := NewService(Deps{Store: st}).ApplyBatch(context.Background(), alice, 7, []reaction.Item{item("a", 1)}, 0)
	if err != nil || len(res.Rejected) != 1 || res.Rejected[0] != (reaction.Rejected{ClientReactID: "a", Code: reaction.CodeLimit}) {
		t.Fatalf("result = %+v, %v", res, err)
	}
	if len(res.Ops) != 1 || res.Ops[0].Status != reaction.StatusRejected || res.Ops[0].Code != reaction.CodeLimit || res.Ops[0].Seq != 0 {
		t.Fatalf("ops = %+v, want the rejection with no seq", res.Ops)
	}
}

// TestApplyBatchFailureStillSignalsCommittedMessages: message 2's tx fails after message 1 committed.
// The batch errors (the handler answers RETRY), but message 1's signal goes out: its resend would only
// replay and signal nothing.
func TestApplyBatchFailureStillSignalsCommittedMessages(t *testing.T) {
	st := &fakeStore{members: 3, failOn: 2, outcomes: map[int64]reaction.MsgOutcome{1: {Signal: signalOf(1, 1, "")}}}
	rec := &recorder{}
	_, err := NewService(Deps{Store: st, Fanout: rec}).ApplyBatch(context.Background(), alice, 7, []reaction.Item{item("a", 1), item("b", 2)}, 0)
	if err == nil {
		t.Fatal("want the transaction failure")
	}
	if len(rec.runs) != 1 || len(rec.runs[0].items) != 1 || rec.runs[0].items[0].Msg != 1 {
		t.Fatalf("signal runs = %+v, want message 1's signal", rec.runs)
	}
}

// TestApplyBatchRefusesMalformed: an empty batch, a bad item or a missing identity is
// a bad request and never reaches the store. There is no cap on the number of ops.
func TestApplyBatchRefusesMalformed(t *testing.T) {
	st := &fakeStore{}
	s := NewService(Deps{Store: st})
	for name, run := range map[string]func() error{
		"no items": func() error { _, err := s.ApplyBatch(context.Background(), alice, 7, nil, 0); return err },
		"a bad item": func() error {
			_, err := s.ApplyBatch(context.Background(), alice, 7, []reaction.Item{{ClientReactID: "x"}}, 0)
			return err
		},
		"no device": func() error {
			_, err := s.ApplyBatch(context.Background(), reaction.Actor{User: "a"}, 7, []reaction.Item{item("a", 1)}, 0)
			return err
		},
		"no conv": func() error {
			_, err := s.ApplyBatch(context.Background(), alice, 0, []reaction.Item{item("a", 1)}, 0)
			return err
		},
	} {
		if err := run(); !errors.Is(err, ErrBadRequest) {
			t.Errorf("%s: err = %v, want ErrBadRequest", name, err)
		}
	}
	if st.calls != 0 {
		t.Fatalf("store called %d times for malformed batches", st.calls)
	}
}

// TestApplyBatchNoCap: 40 ops are fine.
func TestApplyBatchNoCap(t *testing.T) {
	st := &fakeStore{outcomes: map[int64]reaction.MsgOutcome{}}
	items := make([]reaction.Item, 40)
	for i := range items {
		items[i] = item(string(rune('a'+i%26))+string(rune('A'+i/26)), 1)
	}
	if _, err := NewService(Deps{Store: st}).ApplyBatch(context.Background(), alice, 7, items, 0); err != nil {
		t.Fatalf("a 40 op batch: %v", err)
	}
}

// TestApplyBatchStampsCommitTime (react observability): every signalled message carries the core's clock
// read after that message's transaction (commit_ms), and an OK batch carries one for its ACK (server_ts).
// A client joins tap, ACK, SIGNAL and pull on (msg, seq); these are the timestamps of the commit itself.
func TestApplyBatchStampsCommitTime(t *testing.T) {
	st := &fakeStore{members: 3, outcomes: map[int64]reaction.MsgOutcome{1: {Signal: signalOf(1, 2, "")}}}
	rec := &recorder{}
	tick := commitClock
	now := func() time.Time { tick += 5; return time.UnixMilli(tick) }
	res, err := NewService(Deps{Store: st, Fanout: rec, Now: now}).ApplyBatch(context.Background(), alice, 7, []reaction.Item{item("a", 1)}, 0)
	if err != nil || len(res.Signals) != 1 {
		t.Fatalf("ApplyBatch = %+v, %v", res, err)
	}
	if got := res.Signals[0].CommitMs; got != commitClock+5 {
		t.Errorf("signal CommitMs = %d, want the clock after the transaction (%d)", got, commitClock+5)
	}
	if res.ServerTs < res.Signals[0].CommitMs || res.ServerTs == 0 {
		t.Errorf("ServerTs = %d, want a clock read at or after the commit (%d)", res.ServerTs, res.Signals[0].CommitMs)
	}
}

// TestApplyBatchReportsOpOutcomes (react observability): per op in batch order, what the op did. The
// store decides applied, noop and rejected for the messages it writes; replayed is decided here when
// every op of a message was answered before (the message is not touched). Nothing reaches the wire.
func TestApplyBatchReportsOpOutcomes(t *testing.T) {
	st := &fakeStore{
		priors: map[string]reaction.Prior{"c": {Item: item("c", 3), Conv: 7, Status: reaction.StatusOK, Seq: 40, Count: 1}},
		outcomes: map[int64]reaction.MsgOutcome{
			1: {Ops: []reaction.OpResult{{ClientReactID: "a", Seq: 41, Status: reaction.StatusOK, Outcome: reaction.OutcomeApplied},
				{ClientReactID: "b", Seq: 42, Status: reaction.StatusOK, Outcome: reaction.OutcomeApplied}}},
			2: {Ops: []reaction.OpResult{{ClientReactID: "d", Seq: 43, Status: reaction.StatusOK, Outcome: reaction.OutcomeNoop}}},
		},
	}
	res, err := NewService(Deps{Store: st}).ApplyBatch(context.Background(), alice, 7,
		[]reaction.Item{item("a", 1), item("d", 2), item("c", 3), item("b", 1)}, 0)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"a:applied", "d:noop", "c:replayed", "b:applied"}
	if len(res.Ops) != len(want) {
		t.Fatalf("Ops = %+v, want %v", res.Ops, want)
	}
	for i, w := range want {
		if got := res.Ops[i].ClientReactID + ":" + res.Ops[i].Outcome; got != w {
			t.Errorf("Ops[%d] = %s, want %s", i, got, w)
		}
	}
}
