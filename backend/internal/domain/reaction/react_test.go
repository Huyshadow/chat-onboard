package reaction

import (
	"strings"
	"testing"
)

func add(id string) Item {
	return Item{ClientReactID: id, ServerID: 42, ReactKey: "heart", Op: OpAdd}
}

// state is a member's view of an existing message where she holds count taps of heart.
func state(count int64) ItemState {
	st := ItemState{Member: true, Exists: true, KnownReact: true, Count: count}
	if count > 0 {
		st.ClearAmounts = map[string]int64{"heart": count}
	}
	return st
}

func TestItemValid(t *testing.T) {
	for _, tc := range []struct {
		name string
		it   Item
		want bool
	}{
		{"add", add("a"), true},
		{"clear", Item{ClientReactID: "a", ServerID: 42, Op: OpClear}, true},
		{"add without a key", Item{ClientReactID: "a", ServerID: 42, Op: OpAdd}, false},
		{"clear with a key", Item{ClientReactID: "a", ServerID: 42, ReactKey: "heart", Op: OpClear}, true},
		{"no id", add(""), false},
		{"NUL id", add("a\x00"), false},
		{"long id", add(strings.Repeat("a", 65)), false},
		{"no message", Item{ClientReactID: "a", ReactKey: "heart", Op: OpAdd}, false},
		{"no op", Item{ClientReactID: "a", ServerID: 42, ReactKey: "heart"}, false},
		{"long press", Item{ClientReactID: "a", ServerID: 42, ReactKey: "heart", Op: OpAdd, Effect: EffectBig}, true},
		{"unknown effect", Item{ClientReactID: "a", ServerID: 42, ReactKey: "heart", Op: OpAdd, Effect: "huge"}, false},
		{"clear with an effect", Item{ClientReactID: "a", ServerID: 42, Op: OpClear, Effect: EffectBig}, false},
	} {
		if got := tc.it.Valid(); got != tc.want {
			t.Errorf("%s: Valid() = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// TestDecideAddsOneTap: every tap is an amount of 1 with no limit short of the column's ceiling, and
// nothing moves a revision: the decision is a row to append, not a counter to bump.
func TestDecideAddsOneTap(t *testing.T) {
	d := Decide(state(4), add("a"))
	if d.Status != StatusOK || !d.Write || d.Amount != 1 || d.Seq != 0 {
		t.Fatalf("decision = %+v, want ok, write, amount 1 (the seq comes from the INSERT)", d)
	}
}

func TestDecideRefusals(t *testing.T) {
	for _, tc := range []struct {
		name string
		st   ItemState
		it   Item
		code string
	}{
		{"not a member", ItemState{Exists: true, KnownReact: true}, add("a"), CodeForbidden},
		{"no such message", ItemState{Member: true, KnownReact: true}, add("a"), CodeUnknownMessage},
		{"recalled", ItemState{Member: true, Exists: true, Recalled: true, KnownReact: true}, add("a"), CodeUnknownMessage},
		{"react not published", ItemState{Member: true, Exists: true}, add("a"), CodeUnknownReact},
		{"at the cap", state(TapCap), add("a"), CodeLimit},
		{"clear by a non-member", ItemState{Exists: true}, Item{ClientReactID: "a", ServerID: 42, Op: OpClear}, CodeForbidden},
	} {
		d := Decide(tc.st, tc.it)
		if d.Status != StatusRejected || d.Code != tc.code || d.Write {
			t.Errorf("%s: decision = %+v, want rejected %s with nothing written", tc.name, d, tc.code)
		}
	}
}

// TestDecideClearAmountIsWhatIsHeld: a clear of one emoji removes what is held of it; a clear of all
// removes the sum of every emoji held. The client's hint (Item.Amount) does not change it.
func TestDecideClearAmountIsWhatIsHeld(t *testing.T) {
	st := ItemState{Member: true, Exists: true, ClearAmounts: map[string]int64{"heart": 3, "like": 2}}
	d := Decide(st, Item{ClientReactID: "a", ServerID: 42, Op: OpClear, ReactKey: "heart", Amount: 99})
	if d.Status != StatusOK || !d.Write || d.Amount != 3 {
		t.Fatalf("clear heart = %+v, want ok, write, amount 3 (not the hint 99)", d)
	}
	d = Decide(st, Item{ClientReactID: "a", ServerID: 42, Op: OpClear})
	if d.Status != StatusOK || !d.Write || d.Amount != 5 {
		t.Fatalf("clear all = %+v, want ok, write, amount 5", d)
	}
}

// TestDecideClearWithNothingStillWrites: a clear of an emoji (or of everything) I hold nothing of is OK
// with amount 0 and still a row, so its id is kept and a lost-ACK resend replays instead of clearing
// what another device added in between. Another emoji's count does not make it a change.
func TestDecideClearWithNothingStillWrites(t *testing.T) {
	st := ItemState{Conv: 1, Member: true, Exists: true, ClearAmounts: map[string]int64{"like": 4}}
	d := Decide(st, Item{ClientReactID: "r", ServerID: 9, Op: OpClear, ReactKey: "heart"})
	if d.Status != StatusOK || !d.Write || d.Amount != 0 {
		t.Fatalf("clear of an emoji not held = %+v, want ok, write, amount 0", d)
	}
	d = Decide(ItemState{Conv: 1, Member: true, Exists: true}, Item{ClientReactID: "r", ServerID: 9, Op: OpClear})
	if d.Status != StatusOK || !d.Write || d.Amount != 0 {
		t.Fatalf("clear of everything with nothing held = %+v, want ok, write, amount 0", d)
	}
}

// TestDecideReplaysTheFirstAnswer: a seen id gets its first answer (ok with the ORIGINAL seq, or
// the same rejection) and writes nothing; other content under the id is id_reused. The effect is
// not part of an op's content.
func TestDecideReplaysTheFirstAnswer(t *testing.T) {
	first := add("a")
	ok := Prior{Item: first, Conv: 7, Status: StatusOK, Seq: 4, Count: 1}
	st := state(2)
	st.Prior, st.Conv = &ok, 7
	d := Decide(st, first)
	if d.Status != StatusOK || !d.Replay || d.Write || d.Seq != 4 {
		t.Fatalf("resend = %+v, want ok, replay, original seq 4", d)
	}
	big := first
	big.Effect = EffectBig
	if d := Decide(st, big); !d.Replay || d.Status != StatusOK {
		t.Fatalf("resend with another effect = %+v, want the first answer", d)
	}
	other := first
	other.ReactKey = "like"
	if d := Decide(st, other); d.Status != StatusRejected || d.Code != CodeIDReused || d.Replay {
		t.Fatalf("same id, other key = %+v, want id_reused (not a replay)", d)
	}
	clr := Item{ClientReactID: "a", ServerID: 42, Op: OpClear}
	if d := Decide(st, clr); d.Code != CodeIDReused {
		t.Fatalf("same id, other op = %+v, want id_reused", d)
	}
	st.Conv = 8
	if d := Decide(st, first); d.Code != CodeIDReused {
		t.Fatalf("same id in another conversation = %+v, want id_reused", d)
	}
	rej := Prior{Item: first, Conv: 7, Status: StatusRejected, Code: CodeLimit}
	st = state(2)
	st.Prior, st.Conv = &rej, 7
	if d := Decide(st, first); d.Status != StatusRejected || d.Code != CodeLimit || !d.Replay {
		t.Fatalf("resend of a rejected id = %+v, want the same rejection", d)
	}
}

// TestDecideReplaysAClearOfAll: a clear of everything is stored as one row per emoji, the last under the
// op's own id, so its prior names an emoji; the same op sent again still replays that row.
func TestDecideReplaysAClearOfAll(t *testing.T) {
	clearAll := Item{ClientReactID: "c", ServerID: 42, Op: OpClear}
	stored := Prior{Item: Item{ClientReactID: "c", ServerID: 42, ReactKey: "like", Op: OpClear}, Conv: 7, Status: StatusOK, Seq: 9, Count: 2}
	st := state(0)
	st.Prior, st.Conv = &stored, 7
	if d := Decide(st, clearAll); !d.Replay || d.Seq != 9 {
		t.Fatalf("resend of a clear of all = %+v, want a replay of seq 9", d)
	}
	if d := Decide(st, add("c")); d.Code != CodeIDReused {
		t.Fatalf("the clear's id reused for an add = %+v, want id_reused", d)
	}
}

func TestItemValidClearWithKey(t *testing.T) {
	for _, tc := range []struct {
		name string
		it   Item
		want bool
	}{
		{"clear one emoji", Item{ClientReactID: "a", ServerID: 42, Op: OpClear, ReactKey: "heart"}, true},
		{"clear one emoji with big", Item{ClientReactID: "a", ServerID: 42, Op: OpClear, ReactKey: "heart", Effect: EffectBig}, false},
		{"clear all with big", Item{ClientReactID: "a", ServerID: 42, Op: OpClear, Effect: EffectBig}, false},
		{"clear NUL key", Item{ClientReactID: "a", ServerID: 42, Op: OpClear, ReactKey: "he\x00"}, false},
		{"clear long key", Item{ClientReactID: "a", ServerID: 42, Op: OpClear, ReactKey: strings.Repeat("k", 65)}, false},
	} {
		if got := tc.it.Valid(); got != tc.want {
			t.Errorf("%s: Valid() = %v, want %v", tc.name, got, tc.want)
		}
	}
}
