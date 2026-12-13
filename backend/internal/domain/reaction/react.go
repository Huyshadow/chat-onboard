package reaction

import (
	"math"
	"strings"
	"time"
)

// Reactions (spec §6.5, §8.8; the append-only log: spec 2026-12-03-react-log-design). A tap is an Item
// in a REACT batch: add 1 to my count of one react on one message, or clear mine. Every member can react
// many times; nobody can block anybody, so there is no owner and no compare-and-set. Three rules keep
// the counts from drifting:
//
//   - Client to server, one tap with an id: a resend of the same client_react_id gets the first
//     answer and never counts twice (the id → seq is kept in react_ops).
//   - A tap is ONE INSERT into react_ops, the log. Its id (the seq) orders a chat's reactions and a
//     client sums the rows it pulled; the server keeps no total and takes no lock on the message row.
//     (Reactions are not in the pts log: the ACK carries each op's seq, a pull carries the rows.)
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

// MaxReactIdentifierBytes bounds reaction keys and client reaction IDs. A huge ID or a
// NUL would fail inside the INSERT and come back as "retry" forever.
const MaxReactIdentifierBytes = 64

// Effects of an add: a click, or a long press (the big play). It only picks the animation the
// message author's pill plays, so it is not part of an op's identity.
const (
	EffectTap = ""
	EffectBig = "big"
)

// The react log (spec 2026-12-03-react-log-design): react_ops is an append-only log and a client
// pulls "the rows after seq N" of a chat instead of counters. A row is one op of one user on one
// message; counts are summed from rows, so nothing is updated in place and a hot message locks no row.

// LogRow is one row of a chat's react log as a pull returns it. Seq is react_ops.id: txid * 4096 + the
// row's ordinal in its transaction, so increasing in a chat in the order the writing transactions started,
// with holes. Amount is 1 for an add and, for a clear, how many
// taps of the emoji it removed (the server counts it; 0 is a no-op that is still a row).
type LogRow struct {
	Seq, ServerID         int64
	User, Key             string
	Device, ClientReactID string
	Op                    OpKind
	Amount                int64
	At                    time.Time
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
	// Amount is the client's hint of how many taps a clear removes (what it believes it holds). The
	// server counts the amount itself; a hint that differs is only logged (react.clear_mismatch).
	// 0 = no hint (an add, or a client that does not send one).
	Amount int64
}

// Valid reports whether the item is well formed. Anything else is a bad request for the whole
// batch, never retried.
func (i Item) Valid() bool {
	if i.ClientReactID == "" || len(i.ClientReactID) > MaxReactIdentifierBytes || strings.ContainsRune(i.ClientReactID, 0) || i.ServerID <= 0 {
		return false
	}
	switch i.Op {
	case OpAdd:
		return i.ReactKey != "" && len(i.ReactKey) <= MaxReactIdentifierBytes && !strings.ContainsRune(i.ReactKey, 0) &&
			(i.Effect == EffectTap || i.Effect == EffectBig)
	case OpClear:
		return len(i.ReactKey) <= MaxReactIdentifierBytes && !strings.ContainsRune(i.ReactKey, 0) && i.Effect == EffectTap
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
// row. Both applied and rejected taps are remembered. Seq is the row's id: a replay answers it again.
type Prior struct {
	Item   Item
	Conv   int64
	Status Status
	Code   string
	Seq    int64
	Count  int64
}

// ItemState is everything Decide needs for one item, read after the actor's advisory lock on the
// message is held (so no other tx of the same user changes the counts under it).
type ItemState struct {
	Prior    *Prior
	Conv     int64 // the batch's conversation
	Member   bool  // the actor is an active member of the conversation
	Exists   bool  // the message exists and is a normal message
	Recalled bool
	// KnownReact: the item's react key is published (an add).
	KnownReact bool
	// Count is the actor's adds of the item's react on the message since their last clear of it (an
	// add): what the TapCap rule limits.
	Count int64
	// ClearAmounts is, per react key, the same count for every react the actor holds on the message
	// (only keys with a count above 0). A clear of one emoji removes ClearAmounts[key] (0 when absent),
	// a clear of all removes every key in it.
	ClearAmounts map[string]int64
}

// Decision is what to do with an item. Write means: append one row (an add: amount 1; a clear: Amount
// taps removed, possibly 0). Replay means: answer with the prior result and write nothing; Seq is then
// the prior row's id, and for a written op the caller sets it from the INSERT.
type Decision struct {
	Status Status
	Code   string
	Write  bool
	Replay bool
	Seq    int64
	// Amount: an add 1; a clear what the server counted (one emoji: ClearAmounts[key]; all: their sum,
	// which the store splits into one row per key).
	Amount int64
}

// Decide runs the server checks in order: dedupe (a seen id replays its answer, other content is
// id_reused), membership (forbidden), message (unknown_message), then per op: the react (unknown_react)
// and the cap (limit) for an add. An add or a clear is then written as a row. A clear with nothing to
// remove (of that emoji, or of anything) is still OK and still a row, with amount 0: the row keeps
// the op's id, so a lost-ACK resend replays it and cannot clear what another device of the actor added
// in between. Dedupe comes first so a retry always gets its first answer, even after the sender lost access.
func Decide(s ItemState, it Item) Decision {
	if p := s.Prior; p != nil {
		// Effect is left out: it only picks an animation. A clear of everything is stored as one row per
		// emoji (the last one under the op's own id), so its prior shows an emoji: a clear of all is
		// the same op as any prior clear.
		sameKey := p.Item.ReactKey == it.ReactKey || (it.Op == OpClear && it.ReactKey == "")
		same := p.Conv == s.Conv && p.Item.ServerID == it.ServerID && sameKey && p.Item.Op == it.Op
		if !same {
			return reject(CodeIDReused)
		}
		return Decision{Status: p.Status, Code: p.Code, Replay: true, Seq: p.Seq, Amount: p.Count}
	}
	if !s.Member {
		return reject(CodeForbidden)
	}
	if !s.Exists || s.Recalled {
		return reject(CodeUnknownMessage)
	}
	if it.Op == OpClear {
		var n int64
		if it.ReactKey != "" {
			n = s.ClearAmounts[it.ReactKey]
		} else {
			for _, v := range s.ClearAmounts {
				n += v
			}
		}
		return Decision{Status: StatusOK, Write: true, Amount: n}
	}
	if !s.KnownReact {
		return reject(CodeUnknownReact)
	}
	if s.Count >= TapCap {
		return reject(CodeLimit)
	}
	return Decision{Status: StatusOK, Write: true, Amount: 1}
}

func reject(code string) Decision { return Decision{Status: StatusRejected, Code: code} }
