package reaction

import "testing"

const heart = "00000000-0000-7000-8000-000000000002"

func add(op string, delta int64) ReactOp {
	return ReactOp{Kind: OpAdd, OpID: op, Conv: 7, Seq: 42, ReactID: heart, Delta: delta}
}

func state(count, rev int64) ReactState {
	return ReactState{Member: true, Exists: true, Count: count, HasReacts: count > 0, Revision: rev,
		Reacts: map[string]string{heart: "heart"}}
}

func TestValid(t *testing.T) {
	for _, tc := range []struct {
		name string
		op   ReactOp
		want bool
	}{
		{"add", add("a", 5), true},
		{"add zero taps", add("a", 0), false},
		{"add past max delta", add("a", MaxDelta+1), false},
		{"add no react", ReactOp{Kind: OpAdd, OpID: "a", Conv: 7, Seq: 42, Delta: 1}, false},
		{"clear", ReactOp{Kind: OpClear, OpID: "a", Conv: 7, Seq: 42}, true},
		{"clear with a react", ReactOp{Kind: OpClear, OpID: "a", Conv: 7, Seq: 42, ReactID: heart}, false},
		{"clear with taps", ReactOp{Kind: OpClear, OpID: "a", Conv: 7, Seq: 42, Delta: 1}, false},
		{"no op id", add("", 1), false},
		{"NUL op id", add("a\x00", 1), false},
		{"long press", ReactOp{Kind: OpAdd, OpID: "a", Conv: 7, Seq: 42, ReactID: heart, Delta: 1, Effect: EffectBig}, true},
		{"unknown effect", ReactOp{Kind: OpAdd, OpID: "a", Conv: 7, Seq: 42, ReactID: heart, Delta: 1, Effect: "huge"}, false},
		{"clear with an effect", ReactOp{Kind: OpClear, OpID: "a", Conv: 7, Seq: 42, Effect: EffectBig}, false},
	} {
		if got := tc.op.Valid(); got != tc.want {
			t.Errorf("%s: Valid() = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestDecideAddsTapsWithNoLimit(t *testing.T) {
	d := Decide(state(2, 8), add("a", 5))
	if d.Code != Applied || !d.Write || d.Count != 7 || d.Revision != 9 || d.ReactKey != "heart" {
		t.Fatalf("2 + 5 = %+v", d)
	}
	d = Decide(state(995, 9), add("b", MaxDelta))
	if d.Code != Applied || d.Count != 1995 || d.Revision != 10 {
		t.Fatalf("995 + 1000 = %+v, want every tap counted", d)
	}
}

func TestDecideStopsAtTheColumnCeiling(t *testing.T) {
	d := Decide(state(MaxCount-3, 9), add("a", 5))
	if d.Code != Applied || d.Count != MaxCount || d.Revision != 10 {
		t.Fatalf("near the ceiling = %+v, want the count to stop at MaxCount", d)
	}
	d = Decide(state(MaxCount, 10), add("b", 1))
	if d.Code != Noop || !d.Write || d.Count != MaxCount || d.Revision != 10 {
		t.Fatalf("at the ceiling = %+v, want a no-op that keeps the revision", d)
	}
}

func TestDecideClear(t *testing.T) {
	clear := ReactOp{Kind: OpClear, OpID: "c", Conv: 7, Seq: 42}
	if d := Decide(state(3, 10), clear); d.Code != Applied || d.Revision != 11 || d.Count != 0 {
		t.Fatalf("clear = %+v", d)
	}
	if d := Decide(state(0, 10), clear); d.Code != Noop || !d.Write || d.Revision != 10 {
		t.Fatalf("nothing to clear = %+v", d)
	}
}

func TestDecideRefusals(t *testing.T) {
	st := state(0, 0)
	st.Member = false
	if d := Decide(st, add("a", 1)); d.Code != Forbidden || d.Write || d.Count != 0 {
		t.Fatalf("non-member = %+v, want FORBIDDEN with no data", d)
	}
	st = state(0, 0)
	st.Recalled = true
	if d := Decide(st, add("a", 1)); d.Code != UnknownMessage {
		t.Fatalf("recalled = %+v", d)
	}
	st = state(0, 0)
	st.Exists = false
	if d := Decide(st, add("a", 1)); d.Code != UnknownMessage {
		t.Fatalf("missing = %+v", d)
	}
	st = state(0, 0)
	st.Reacts = map[string]string{}
	if d := Decide(st, add("a", 1)); d.Code != UnknownFrame {
		t.Fatalf("retired react = %+v", d)
	}
}

func TestDecideReplaysTheFirstAnswer(t *testing.T) {
	op := add("a", 5)
	first := Decide(state(2, 8), op)
	ev := EventFor(op, Actor{User: "tom", Device: "pc"}, first, 120)
	st := state(7, 9)
	p := PriorOf(ev)
	st.Prior = &p
	d := Decide(st, op)
	if d.Code != Applied || !d.Replay || d.Write || d.Count != 7 || d.Revision != 9 || d.EventSeq != 120 || d.ReactKey != "heart" {
		t.Fatalf("resend = %+v, want the first answer", d)
	}
	if d := Decide(st, add("a", 4)); d.Code != IDReuse {
		t.Fatalf("same op id, other delta = %+v, want ID_REUSE", d)
	}
	// Dedupe comes before membership: a retry gets its answer even after the sender left.
	st.Member = false
	if d := Decide(st, op); d.Code != Applied || !d.Replay {
		t.Fatalf("resend after leaving = %+v", d)
	}
}

func TestPriorOfANoopClear(t *testing.T) {
	op := ReactOp{Kind: OpClear, OpID: "c", Conv: 7, Seq: 42}
	d := Decide(state(0, 4), op)
	p := PriorOf(EventFor(op, Actor{User: "tom", Device: "pc"}, d, 5))
	if p.Op != op || p.Code != Noop || p.Revision != 4 || p.Count != 0 {
		t.Fatalf("prior = %+v", p)
	}
}

func TestEffectRidesTheEventAndNeverTurnsAResendAway(t *testing.T) {
	op := add("a", 1)
	op.Effect = EffectBig
	first := Decide(state(0, 3), op)
	ev := EventFor(op, Actor{User: "tom", Device: "pc"}, first, 50)
	if ev.Effect != EffectBig {
		t.Fatalf("event effect = %q, want %q", ev.Effect, EffectBig)
	}
	if p := PriorOf(ev); p.Op.Effect != EffectBig {
		t.Fatalf("prior effect = %q", p.Op.Effect)
	}
	// A row stored without its effect (written before the column) still answers the resend.
	ev.Effect = ""
	st := state(1, 4)
	p := PriorOf(ev)
	st.Prior = &p
	if d := Decide(st, op); d.Code != Applied || !d.Replay {
		t.Fatalf("resend of a long press = %+v, want the first answer", d)
	}
}
