package reaction

import "testing"

const (
	like  = "00000000-0000-7000-8000-000000000001"
	heart = "00000000-0000-7000-8000-000000000002"
)

var alice = Actor{User: "alice", Device: "phone"}

func sel(op string, react string, base int64) FrameOp {
	return FrameOp{Kind: OpSelect, OpID: op, Conv: 1, Seq: 5, ReactID: react, BaseRevision: base}
}

func rem(op string, base int64) FrameOp {
	return FrameOp{Kind: OpRemove, OpID: op, Conv: 1, Seq: 5, BaseRevision: base}
}

// open is a message alice may frame: she is a member, it exists, both reacts are published.
func open() FrameState {
	return FrameState{Member: true, Exists: true, Reacts: map[string]string{like: "like", heart: "heart"}}
}

func framed(owner string, ownerMember bool, rev int64) FrameState {
	s := open()
	s.Frame = &Frame{ReactID: like, ReactKey: "like", Owner: owner}
	s.OwnerMember = ownerMember
	s.Revision = rev
	return s
}

// TestDecide runs the server checks in order: dedupe, membership and owner, message, frame,
// revision, no-op. Each row breaks exactly one of them.
func TestDecide(t *testing.T) {
	prior := func(s FrameState, p Prior) FrameState { s.Prior = &p; return s }
	removed := open()
	removed.Revision = 2
	recalled := open()
	recalled.Recalled = true
	gone := open()
	gone.Exists = false
	notMember := framed("bob", true, 1)
	notMember.Member = false

	cases := []struct {
		name  string
		state FrameState
		op    FrameOp
		want  Decision
	}{
		{"first select on an empty frame", open(), sel("o1", like, 0),
			Decision{Code: Applied, Write: true, Frame: &Frame{ReactID: like, ReactKey: "like", Owner: "alice"}, Revision: 1}},
		{"owner replaces their frame", framed("alice", true, 1), sel("o1", heart, 1),
			Decision{Code: Applied, Write: true, Frame: &Frame{ReactID: heart, ReactKey: "heart", Owner: "alice"}, Revision: 2}},
		{"owner removes their frame", framed("alice", true, 1), rem("o1", 1),
			Decision{Code: Applied, Write: true, Revision: 2}},
		{"owner picks the frame already there: no-op", framed("alice", true, 1), sel("o1", like, 1),
			Decision{Code: Noop, Write: true, Frame: &Frame{ReactID: like, ReactKey: "like", Owner: "alice"}, Revision: 1}},
		{"remove on an empty frame: no-op", open(), rem("o1", 0),
			Decision{Code: Noop, Write: true, Revision: 0}},
		{"another member's frame: forbidden with the owner's frame", framed("bob", true, 1), sel("o1", heart, 1),
			Decision{Code: Forbidden, Frame: &Frame{ReactID: like, ReactKey: "like", Owner: "bob"}, Revision: 1}},
		{"owner checked before the revision", framed("bob", true, 1), rem("o1", 0),
			Decision{Code: Forbidden, Frame: &Frame{ReactID: like, ReactKey: "like", Owner: "bob"}, Revision: 1}},
		{"owner left: open to anyone", framed("bob", false, 1), sel("o1", heart, 1),
			Decision{Code: Applied, Write: true, Frame: &Frame{ReactID: heart, ReactKey: "heart", Owner: "alice"}, Revision: 2}},
		{"after the owner removed it: open again", removed, sel("o1", heart, 2),
			Decision{Code: Applied, Write: true, Frame: &Frame{ReactID: heart, ReactKey: "heart", Owner: "alice"}, Revision: 3}},
		{"stale revision on an empty frame: conflict", removed, sel("o1", heart, 1),
			Decision{Code: Conflict, Revision: 2}},
		{"stale revision on own frame: conflict", framed("alice", true, 3), sel("o1", heart, 2),
			Decision{Code: Conflict, Frame: &Frame{ReactID: like, ReactKey: "like", Owner: "alice"}, Revision: 3}},
		{"not a member", notMember, sel("o1", heart, 1), Decision{Code: Forbidden}},
		{"message does not exist", gone, sel("o1", like, 0), Decision{Code: UnknownMessage}},
		{"message recalled", recalled, sel("o1", like, 0), Decision{Code: UnknownMessage}},
		{"react not published", open(), sel("o1", "nope", 0), Decision{Code: UnknownFrame}},
		{"remove names no react, so no frame check", open(), rem("o1", 0),
			Decision{Code: Noop, Write: true}},
		{"same op again: the first answer, nothing written",
			prior(framed("bob", true, 9), Prior{Op: sel("o1", like, 0), Code: Applied, EventSeq: 7, Revision: 1,
				Frame: &Frame{ReactID: like, ReactKey: "like", Owner: "alice"}}),
			sel("o1", like, 0),
			Decision{Code: Applied, Replay: true, EventSeq: 7, Revision: 1, Frame: &Frame{ReactID: like, ReactKey: "like", Owner: "alice"}}},
		{"same op id, other content: id reuse",
			prior(open(), Prior{Op: sel("o1", like, 0), Code: Applied, EventSeq: 7, Revision: 1}),
			sel("o1", heart, 0), Decision{Code: IDReuse}},
		{"same op id, other kind: id reuse",
			prior(open(), Prior{Op: sel("o1", like, 0), Code: Applied, EventSeq: 7, Revision: 1}),
			rem("o1", 0), Decision{Code: IDReuse}},
		{"dedupe comes before membership: an ex-member's retry still gets its answer",
			prior(FrameState{}, Prior{Op: rem("o1", 0), Code: Noop, EventSeq: 4}),
			rem("o1", 0), Decision{Code: Noop, Replay: true, EventSeq: 4}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := Decide(c.state, c.op, alice)
			if !sameDecision(got, c.want) {
				t.Fatalf("Decide = %+v (frame %+v), want %+v (frame %+v)", got, got.Frame, c.want, c.want.Frame)
			}
		})
	}
}

func sameDecision(a, b Decision) bool {
	if (a.Frame == nil) != (b.Frame == nil) || (a.Frame != nil && *a.Frame != *b.Frame) {
		return false
	}
	a.Frame, b.Frame = nil, nil
	return a == b
}

// TestFrameOpValid: what the core refuses as bad_request before any lookup.
func TestFrameOpValid(t *testing.T) {
	long := make([]byte, 65)
	for i := range long {
		long[i] = 'x'
	}
	for _, c := range []struct {
		op   FrameOp
		want bool
	}{
		{sel("o1", like, 0), true},
		{rem("o1", 3), true},
		{FrameOp{Kind: OpSelect, OpID: "o1", Conv: 1, Seq: 5}, false},                        // select without a react
		{FrameOp{Kind: OpRemove, OpID: "o1", Conv: 1, Seq: 5, ReactID: like}, false},         // remove naming one
		{FrameOp{Kind: OpSelect, OpID: "", Conv: 1, Seq: 5, ReactID: like}, false},           // no op id
		{FrameOp{Kind: OpSelect, OpID: string(long), Conv: 1, Seq: 5, ReactID: like}, false}, // op id too long
		{FrameOp{Kind: OpSelect, OpID: "a\x00", Conv: 1, Seq: 5, ReactID: like}, false},      // NUL
		{FrameOp{Kind: OpSelect, OpID: "o1", Conv: 0, Seq: 5, ReactID: like}, false},         // conv
		{FrameOp{Kind: OpSelect, OpID: "o1", Conv: 1, Seq: 0, ReactID: like}, false},         // seq
		{FrameOp{Kind: OpSelect, OpID: "o1", Conv: 1, Seq: 5, ReactID: like, BaseRevision: -1}, false},
		{FrameOp{Kind: 9, OpID: "o1", Conv: 1, Seq: 5}, false},
	} {
		if got := c.op.Valid(); got != c.want {
			t.Errorf("%+v.Valid() = %v, want %v", c.op, got, c.want)
		}
	}
}
