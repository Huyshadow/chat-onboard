// Package audit is the append-only, hash-chained audit trail (ZL-M7 A8, handbook ch16.3 and drill
// 4): who did what to which object, and whether it was allowed. It never carries content (a
// message body, file bytes), only identifiers.
package audit

import "time"

// Event is one sensitive action: who did what to which object, and whether it was allowed.
type Event struct {
	ActorUser, ActorDevice string
	Action                 string // e.g. "message.recall", "media.read"
	Object                 string // e.g. "conv/1/seq/5", "media/<id>"
	Outcome                string // "allow" or "deny"
}

// Row is a stored Event with its place in the chain. At keeps microsecond precision and the
// hashes stay raw bytes: both are inputs of the hash the verifier recomputes.
type Row struct {
	ID int64
	At time.Time
	Event
	PrevHash, Hash []byte
}

// Report is what verification found: how many rows it checked (a count), the head hash (copy it
// somewhere the database admin can't write, and a later verify proves nothing before it was
// rewritten), and the first row that does not verify, if any.
type Report struct {
	Rows   int
	Head   []byte
	BadID  int64
	Reason string
}
