package reaction

import (
	"strings"
	"testing"
)

func add(id string) Item {
	return Item{ClientReactID: id, ServerID: 42, ReactKey: "heart", Op: OpAdd}
}

func state(count, rev int64) ItemState {
	return ItemState{Member: true, Exists: true, KnownReact: true, Count: count, HasReacts: count > 0, Revision: rev}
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

// TestDecideAddsOneTapAndMovesTheRevByOne: every tap is +1 with no limit short of the column's
// ceiling, and the revision moves by exactly one per applied tap (not per batch).
func TestDecideAddsOneTapAndMovesTheRevByOne(t *testing.T) {
	d := Decide(state(4, 9), add("a"))
	if d.Status != StatusOK || !d.Write || d.Count != 5 || d.Rev != 10 {
		t.Fatalf("decision = %+v, want ok, write, count 5, rev 10", d)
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
		{"at the cap", state(TapCap, 3), add("a"), CodeLimit},
	} {
		d := Decide(tc.st, tc.it)
		if d.Status != StatusRejected || d.Code != tc.code || d.Write {
			t.Errorf("%s: decision = %+v, want rejected %s with nothing written", tc.name, d, tc.code)
		}
	}
}

func TestDecideClear(t *testing.T) {
	d := Decide(state(3, 5), Item{ClientReactID: "a", ServerID: 42, Op: OpClear})
	if d.Status != StatusOK || !d.Write || d.Count != 0 || d.Rev != 6 {
		t.Fatalf("clear = %+v, want ok, count 0, rev 6", d)
	}
}

// TestDecideReplaysTheFirstAnswer: a seen id gets its first answer (ok with the ORIGINAL rev, or
// the same rejection) and writes nothing; other content under the id is id_reused. The effect is
// not part of an op's content.
func TestDecideReplaysTheFirstAnswer(t *testing.T) {
	first := add("a")
	ok := Prior{Item: first, Conv: 7, Status: StatusOK, Rev: 4, Count: 2}
	st := state(2, 6)
	st.Prior, st.Conv = &ok, 7
	d := Decide(st, first)
	if d.Status != StatusOK || !d.Replay || d.Write || d.Rev != 4 || d.Count != 2 {
		t.Fatalf("resend = %+v, want ok, replay, original rev 4", d)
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
	st = state(2, 6)
	st.Prior, st.Conv = &rej, 7
	if d := Decide(st, first); d.Status != StatusRejected || d.Code != CodeLimit || !d.Replay {
		t.Fatalf("resend of a rejected id = %+v, want the same rejection", d)
	}
}

func TestDecideClearEmojiWithNothingIsOKSameRev(t *testing.T) {
	d := Decide(ItemState{Conv: 1, Member: true, Exists: true, Revision: 5}, Item{ClientReactID: "r", ServerID: 9, Op: OpClear, ReactKey: "heart"})
	if d.Status != StatusOK || d.Write || d.Rev != 5 {
		t.Fatalf("%+v", d)
	}
}

func TestDecideClearEmojiWrites(t *testing.T) {
	d := Decide(ItemState{Conv: 1, Member: true, Exists: true, Revision: 5, HasReactKey: true}, Item{ClientReactID: "r", ServerID: 9, Op: OpClear, ReactKey: "heart"})
	if !d.Write || d.Rev != 6 || d.Status != StatusOK || d.Count != 0 {
		t.Fatalf("%+v", d)
	}
}

// TestDecideClearEmojiIgnoresOtherEmojis: HasReacts (something else of mine) does not make a clear
// of another emoji a change.
func TestDecideClearEmojiIgnoresOtherEmojis(t *testing.T) {
	d := Decide(ItemState{Conv: 1, Member: true, Exists: true, Revision: 5, HasReacts: true}, Item{ClientReactID: "r", ServerID: 9, Op: OpClear, ReactKey: "heart"})
	if d.Status != StatusOK || d.Write || d.Rev != 5 {
		t.Fatalf("%+v", d)
	}
}

func TestDecideClearAllWithNothingIsOKSameRev(t *testing.T) {
	d := Decide(state(0, 3), Item{ClientReactID: "a", ServerID: 42, Op: OpClear})
	if d.Status != StatusOK || d.Write || d.Rev != 3 {
		t.Fatalf("%+v", d)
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
