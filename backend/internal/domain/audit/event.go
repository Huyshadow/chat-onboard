package audit

import "time"

// Event records identifiers and the outcome of a sensitive action, never content.
type Event struct{ ActorUser, ActorDevice, Action, Object, Outcome string }

// Row preserves Postgres microsecond timestamps and raw hash-chain bytes.
type Row struct {
	ID int64
	At time.Time
	Event
	PrevHash, Hash []byte
}

// Report describes verification: Rows is the number checked, Head is the hash.
type Report struct {
	Rows   int
	Head   []byte
	BadID  int64
	Reason string
}
