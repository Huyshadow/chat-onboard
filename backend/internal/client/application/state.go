package application

import (
	"sync"

	"github.com/google/uuid"
)

// Verdict is what the client decides about an incoming seq for a conversation.
type Verdict int

const (
	Next      Verdict = iota // seq == cursor+1: show it and advance
	Duplicate                // seq <= cursor: already have it (redelivery, or our own ACK raced a SYNC)
	Gap                      // seq > cursor+1: the messages in between are not in this device's log
)

// String names the verdict for test failures and logs.
func (v Verdict) String() string {
	return [...]string{"Next", "Duplicate", "Gap"}[v]
}

// State is this DEVICE's sync cursor per conversation: "I have every message up to seq N"
// (artifact §5). It is per device on purpose: the phone and the laptop each know how far
// they got. The READ cursor (per user) lives on the server instead.
//
// The artifact keeps the sync cursor server-side too; we keep it in a JSON file so you can
// open it and see exactly what a device "knows". DeskFlow will keep it in its local store.
//
// It also holds the OUTBOX: messages typed but not yet ACKed, in typing order. Keeping them
// in the same file as the cursors means one atomic write covers both, and a crash or quit
// never loses something the user saw as "sending" (artifact §8: local store first).
type State struct {
	store   StateStore
	mu      sync.Mutex
	saveMu  sync.Mutex // serializes Save: two writers on one .tmp file would interleave
	Cursors map[int64]int64
	Outbox  []PendingMessage
	DevSeqs map[int64]int64 // conv → last dev_seq handed out in this incarnation
	Inc     string          // this state file's incarnation (random, never reused)
	// Pts (v5, spec §6.1) is how far this device has applied its user's update log: every update
	// up to Pts is in Cursors. HELLO carries it, and getDifference starts from it.
	Pts int64
}

// LoadState reads the stored state, or starts empty if this device has never run. A brand
// new device has pts 0, so its first getDifference answers too_far and it loads history.
func LoadState(s StateStore) (*State, error) {
	snap, err := s.Load()
	if err != nil {
		return nil, err
	}
	st := &State{store: s, Cursors: snap.Cursors, Outbox: snap.Outbox, DevSeqs: snap.DevSeqs, Inc: snap.Inc, Pts: snap.Pts}
	if st.Cursors == nil {
		st.Cursors = map[int64]int64{}
	}
	if st.DevSeqs == nil {
		st.DevSeqs = map[int64]int64{}
	}
	if st.Inc == "" {
		st.startIncarnation()
	}
	return st, nil
}

// startIncarnation gives this state a fresh incarnation and numbers any pending messages from 1
// within it, in queue order.
//
// Why a new incarnation instead of continuing the old count: the old count is exactly what was
// lost. Guessing it from the server's "expect" is unsafe while a window of old-numbered copies
// is in flight, because one of them can match the server's counter by chance and commit ahead
// of messages typed before it (review 2, finding #1). A new incarnation has its own count on
// the server, starting at 1, so there is nothing to guess.
//
// It also upgrades M1 state files, whose outbox entries have dev_seq 0 (finding #2): numbering
// them keeps them inside the ordering check instead of letting newer messages overtake them.
// A pending message that was in fact already committed is still caught by dedupe (by id).
func (s *State) startIncarnation() {
	s.Inc = uuid.NewString()
	s.DevSeqs = map[int64]int64{}
	for i := range s.Outbox {
		m := &s.Outbox[i]
		s.DevSeqs[m.ConvID]++
		m.DevSeq, m.Inc = s.DevSeqs[m.ConvID], s.Inc
	}
}

// GetPts returns how far the device has applied its update log.
func (s *State) GetPts() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.Pts
}

// SetPts moves the device's pts forward to pts; it never moves backward.
func (s *State) SetPts(pts int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.Pts = max(s.Pts, pts)
}

// ResetPts sets the device's pts to pts even when that is lower: the server's too_far snapshot is
// the new truth (its pts may be below ours after the server lost state).
func (s *State) ResetPts(pts int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.Pts = pts
}

// Cursor returns the highest contiguous seq this device has for conv.
func (s *State) Cursor(conv int64) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.Cursors[conv]
}

// Apply classifies seq and advances the cursor only for Next. The cursor never jumps over a
// hole: that's what lets "SYNC from cursor" always fill exactly what's missing.
func (s *State) Apply(conv, seq int64) Verdict {
	s.mu.Lock()
	defer s.mu.Unlock()
	cur := s.Cursors[conv]
	switch {
	case seq <= cur:
		return Duplicate
	case seq == cur+1:
		s.Cursors[conv] = seq
		return Next
	default:
		return Gap
	}
}

// SkipTo moves the cursor forward to seq without a message: used when the Log itself says the
// seqs in between don't exist (see Client.onSyncResult). Never moves backward.
func (s *State) SkipTo(conv, seq int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if seq > s.Cursors[conv] {
		s.Cursors[conv] = seq
	}
}

// Enqueue numbers a message with the conversation's next dev_seq and appends it to the
// outbox. The caller saves right after, BEFORE writing the message to the socket: if we crash
// in between, the message is resent on the next start with the same id and dev_seq.
// The counter lives in the same file as the outbox, so they can never disagree after a crash.
func (s *State) Enqueue(m PendingMessage) PendingMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	if m.DevSeq == 0 {
		s.DevSeqs[m.ConvID]++
		m.DevSeq = s.DevSeqs[m.ConvID]
	}
	m.Inc = s.Inc
	s.Outbox = append(s.Outbox, m)
	return m
}

// Pending returns the conversation's unsent messages, oldest first (a copy).
func (s *State) Pending(conv int64) []PendingMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []PendingMessage
	for _, m := range s.Outbox {
		if m.ConvID == conv {
			out = append(out, m)
		}
	}
	return out
}

// Renumber gives the conversation's pending messages consecutive dev_seqs starting at from,
// in queue order, and moves the counter to the last one. Used to close a hole left by a
// message the server refused for good (see Client.onSendFailed).
func (s *State) Renumber(conv, from int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := from
	for i := range s.Outbox {
		if s.Outbox[i].ConvID == conv {
			s.Outbox[i].DevSeq = next
			next++
		}
	}
	s.DevSeqs[conv] = next - 1
}

// Ack removes a message from the outbox and reports whether it was there. An ACK for an id we
// no longer hold (a duplicate ACK after a resend) returns false and changes nothing.
func (s *State) Ack(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, m := range s.Outbox {
		if m.ClientMsgID == id {
			s.Outbox = append(s.Outbox[:i], s.Outbox[i+1:]...)
			return true
		}
	}
	return false
}

// Head returns the oldest unsent message of one conversation (the first one pump sends).
func (s *State) Head(conv int64) (PendingMessage, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, m := range s.Outbox {
		if m.ConvID == conv {
			return m, true
		}
	}
	return PendingMessage{}, false
}

// Find returns a pending message by id (used to resend it after a "retry" error).
func (s *State) Find(id string) (PendingMessage, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, m := range s.Outbox {
		if m.ClientMsgID == id {
			return m, true
		}
	}
	return PendingMessage{}, false
}

// PendingConvs lists conversations that have unsent messages, in the order their oldest
// pending message was typed. On reconnect the client starts each of these queues.
func (s *State) PendingConvs() []int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []int64
	seen := map[int64]bool{}
	for _, m := range s.Outbox {
		if !seen[m.ConvID] {
			seen[m.ConvID] = true
			out = append(out, m.ConvID)
		}
	}
	return out
}

// snapshot copies the persistent fields under s.mu. A nil outbox stays nil (see StateSnapshot).
func (s *State) snapshot() StateSnapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	snap := StateSnapshot{Inc: s.Inc, Pts: s.Pts, Cursors: make(map[int64]int64, len(s.Cursors)), DevSeqs: make(map[int64]int64, len(s.DevSeqs))}
	for k, v := range s.Cursors {
		snap.Cursors[k] = v
	}
	for k, v := range s.DevSeqs {
		snap.DevSeqs[k] = v
	}
	if s.Outbox != nil {
		snap.Outbox = append([]PendingMessage{}, s.Outbox...)
	}
	return snap
}

// Save writes the state atomically and durably, the media chunk recipe (handbook ch05):
//
//	write temp → fsync temp → rename over the old file → fsync the directory
//
// The rename alone makes a crash leave either the old file or the new one, never half of each,
// but only for a process crash. After a power cut the kernel may not have written the temp
// file's bytes (fsync 1) or the rename itself (fsync 2), and the message the UI showed as
// pending would be gone. A failed fsync stops before the rename so the old file stays good.
// (The steps live in client/adapters/filesystem; this is the rule they implement.)
func (s *State) Save() error {
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	return s.store.Save(s.snapshot())
}

// SaveLazy is Save without the two fsyncs: still atomic (temp + rename, so a crash leaves the old
// file or the new one), but a power cut may lose the latest version. Right for changes whose loss
// is harmless (handbook ch05: pick your rung of the durability ladder per piece of data):
//   - a cursor that moved forward: losing it means a re-SYNC, the client drops repeated seqs;
//   - an ACKed message removed from the outbox: losing that means one resend, which dedupe answers;
//   - a renumbered queue: the server answers out_of_order again and the client renumbers again.
//
// Only ADDING to the outbox needs Save: a message the UI showed as pending must survive. Using
// fsync for everything made a 100-message burst trickle at disk-flush speed (F_FULLFSYNC on
// macOS), which a rate-limit test caught.
func (s *State) SaveLazy() error {
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	return s.store.SaveLazy(s.snapshot())
}
