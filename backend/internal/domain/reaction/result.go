package reaction

// MsgState is one message's reaction state as the ACK and a pull show it: its reaction_rev, the total
// count per emoji (every member's taps added up) and the emojis the asker has on it, sorted. Counts
// and Mine are never nil.
type MsgState struct {
	Msg, Rev int64
	Counts   map[string]int
	Mine     []string
}

// Rejected is an op that could not apply, with the code of the refusal.
type Rejected struct{ ClientReactID, Code string }

// MsgOutcome is what applying one message's ops committed. State is nil when the actor has no view of
// the message (not a member, no such message, recalled): its ops are all in Rejected. Changed means
// at least one op really changed the counts (the rev moved); Effect is the last applied add's effect
// (EffectTap or EffectBig), what the REACT_SIGNAL carries.
type MsgOutcome struct {
	State    *MsgState
	Changed  bool
	Effect   string
	Rejected []Rejected
}
