package reaction

import (
	"math"
	"strings"
	"time"
)

// Reactions in v1 (spec §6.5, §8.8). A tap is an Item in a REACT batch: add 1 to my count of one
// react on one message, or clear all of mine. Every member can react many times; nobody can block
// anybody, so there is no owner and no compare-and-set. Three rules keep the counts from drifting:
//
//   - Client to server, one tap with an id: a resend of the same client_react_id gets the first
//     answer and never counts twice (the id → rev is kept in react_ops).
//   - messages.reaction_revision is +1 per applied tap, under the message row's lock. That rev
//     orders a message's reactions: a client replaces its counts only when the rev is newer.
//     (v10: reactions are not in the pts log; the sender's ACK and a pull carry the counts.)
//   - A refused tap writes no count; it is a REJECTED answer that is also kept, so a resend of it
//     gets the same answer.

// OpKind is what a tap asks for.
type OpKind uint8

const (
	OpAdd   OpKind = iota + 1 // add one tap of ReactKey for the actor
	OpClear                   // remove the actor's reacts on the message: one emoji (ReactKey set) or all
)

// String is the op's name in react_ops and on the wire.
func (o OpKind) String() string {
	switch o {
	case OpAdd:
		return "add"
	case OpClear:
		return "clear"
	}
	return ""
}

// TapCap is the most one member's count of one react can hold: the ceiling of the int column, not a
// product limit (taps are otherwise unlimited). A tap past it is REJECTED `limit`, so a client
// spamming one message for weeks cannot overflow the write.
const TapCap = math.MaxInt32

// A REACT batch has no item cap (v10): the frame size limit and the client's 500 ms flush are the
// only bounds.

// maxID caps a client_react_id like chat caps client_msg_id: it is indexed, so a huge value or a
// NUL would fail inside the INSERT and come back as "retry" forever.
const maxID = 64

// Effects of an add: a click, or a long press (the big play). It only picks the animation the
// message author's pill plays, so it is not part of an op's identity.
const (
	EffectTap = ""
	EffectBig = "big"
)

// The react log (spec 2026-12-03-react-log-design): react_ops is an append-only log and a client
// pulls "the rows after seq N" of a chat instead of counters. A row is one op of one user on one
// message; counts are summed from rows, so nothing is updated in place and a hot message locks no row.

// LogRow is one row of a chat's react log as a pull returns it. Seq is react_ops.id: increasing in
// a chat but with holes (the sequence is global). Amount is 1 for an add and, for a clear, how many
// taps of the emoji it removed (the server counts it; 0 is a no-op that is still a row).
type LogRow struct {
	Seq, ServerID int64
	User, Key     string
	Op            OpKind
	Amount        int64
	At            time.Time
}

// LogPage is one answer of the log pull. Status is LogStatusOK, or the chat's refusal (then Rows is
// empty). LastSeq is the seq of the last row in Rows (the client's next since); More says the page
// was cut at the limit; LogStartSeq is the oldest seq the log still keeps, so a client whose since is
// older than that has lost rows and must take a fresh start (RESYNC_REQUIRED).
type LogPage struct {
	Status               string
	Rows                 []LogRow
	LastSeq, LogStartSeq int64
	More                 bool
}

// Statuses of a LogPage. The strings are the wire's.
const (
	LogStatusOK        = ""
	LogStatusResync    = "RESYNC_REQUIRED" // since is older than the log keeps
	LogStatusForbidden = "FORBIDDEN"       // the caller is not an active member of the chat
)

// Actor is the member's device that sent the batch. Dedupe is per (user, device, client_react_id).
type Actor struct {
	User   string
	Device string
}

// Item is one tap of a REACT batch as the client sent it. ClientReactID is drawn by the client and
// reused on every resend of the same tap: it is the idempotency key.
type Item struct {
	ClientReactID string
	ServerID      int64
	ReactKey      string // the react's key; on a clear: that emoji only, empty = all of mine
	Op            OpKind
	Effect        string // EffectTap or EffectBig
}

// Valid reports whether the item is well formed. Anything else is a bad request for the whole
// batch, never retried.
func (i Item) Valid() bool {
	if i.ClientReactID == "" || len(i.ClientReactID) > maxID || strings.ContainsRune(i.ClientReactID, 0) || i.ServerID <= 0 {
		return false
	}
	switch i.Op {
	case OpAdd:
		return i.ReactKey != "" && len(i.ReactKey) <= maxID && !strings.ContainsRune(i.ReactKey, 0) &&
			(i.Effect == EffectTap || i.Effect == EffectBig)
	case OpClear:
		return len(i.ReactKey) <= maxID && !strings.ContainsRune(i.ReactKey, 0) && i.Effect == EffectTap
	}
	return false
}

// Status of an item's answer.
type Status string

const (
	StatusOK       Status = "ok"
	StatusRejected Status = "rejected"
)

// Codes of a rejected item.
const (
	CodeForbidden      = "forbidden"       // not an active member, or a disabled user / revoked device
	CodeUnknownMessage = "unknown_message" // no such server_id, a recall row, or recalled
	CodeUnknownReact   = "unknown_react"   // the react key is not in the published catalogue
	CodeIDReused       = "id_reused"       // this id was used for other content (not stored: the id is taken)
	CodeLimit          = "limit"           // the member's count of this react is at TapCap
)

// Prior is the answer an earlier tap with the same (user, device, client_react_id) got: its react_ops
// row. Both applied and rejected taps are remembered.
type Prior struct {
	Item   Item
	Conv   int64
	Status Status
	Code   string
	Rev    int64
	Count  int64
}

// ItemState is everything Decide needs for one item, read under the message row's lock.
type ItemState struct {
	Prior    *Prior
	Conv     int64 // the batch's conversation
	Member   bool  // the actor is an active member of the conversation
	Exists   bool  // the message exists and is a normal message
	Recalled bool
	Revision int64 // the message's reaction_revision now
	// KnownReact: the item's react key is published (an add).
	KnownReact bool
	// Count is the actor's count of the item's react on the message now (an add).
	Count int64
	// HasReacts: the actor has any react on the message (a clear of all).
	HasReacts bool
	// HasReactKey: the actor has the item's react on the message (a clear of one emoji).
	HasReactKey bool
}

// Decision is what to do with an item. Write means: store Count (an add) or delete the actor's rows
// (a clear) at Rev. Replay means: answer with the prior result and write nothing.
type Decision struct {
	Status Status
	Code   string
	Write  bool
	Replay bool
	Rev    int64
	Count  int64 // the actor's absolute count of the react after the tap (0 for a clear)
}

// Decide runs the server checks in order: dedupe (a seen id replays its answer, other content is
// id_reused), membership (forbidden), message (unknown_message), then per op: the react (unknown_react)
// and the cap (limit) for an add, then apply at the next rev. A clear with nothing to remove (of that
// emoji, or of anything) is OK at the SAME rev with nothing written: not an error, and no one is told.
// Dedupe comes first so a retry always gets its first answer, even after the sender lost access.
func Decide(s ItemState, it Item) Decision {
	if p := s.Prior; p != nil {
		// Effect is left out: it only picks an animation.
		same := p.Conv == s.Conv && p.Item.ServerID == it.ServerID && p.Item.ReactKey == it.ReactKey && p.Item.Op == it.Op
		if !same {
			return reject(CodeIDReused)
		}
		return Decision{Status: p.Status, Code: p.Code, Replay: true, Rev: p.Rev, Count: p.Count}
	}
	if !s.Member {
		return reject(CodeForbidden)
	}
	if !s.Exists || s.Recalled {
		return reject(CodeUnknownMessage)
	}
	if it.Op == OpClear {
		has := s.HasReacts
		if it.ReactKey != "" {
			has = s.HasReactKey
		}
		if !has {
			return Decision{Status: StatusOK, Rev: s.Revision}
		}
		return Decision{Status: StatusOK, Write: true, Rev: s.Revision + 1}
	}
	if !s.KnownReact {
		return reject(CodeUnknownReact)
	}
	if s.Count >= TapCap {
		return reject(CodeLimit)
	}
	return Decision{Status: StatusOK, Write: true, Rev: s.Revision + 1, Count: s.Count + 1}
}

func reject(code string) Decision { return Decision{Status: StatusRejected, Code: code} }
