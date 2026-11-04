package cli

import (
	"encoding/json"

	"errors"
	"github.com/google/uuid"
	"io/fs"
	"os"
	"path/filepath"
	"sync"

	"github.com/huydang/backend/internal/contract/proto"
)

// Verdict is what the client decides about an incoming seq for a conversation.
type Verdict int

const (
	Next      Verdict = iota // seq == cursor+1: show it and advance
	Duplicate                // seq <= cursor: already have it (redelivery, or our own ACK raced a SYNC)
	Gap                      // seq > cursor+1: something is missing, ask SYNC(from = cursor)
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
	path    string
	mu      sync.Mutex
	saveMu  sync.Mutex      // serializes Save: two writers on one .tmp file would interleave
	Cursors map[int64]int64 `json:"cursors"`
	Outbox  []proto.SendMsg `json:"outbox"`
	DevSeqs map[int64]int64 `json:"dev_seqs"` // conv → last dev_seq handed out in this incarnation
	Inc     string          `json:"inc"`      // this state file's incarnation (random, never reused)
}

// LoadState reads the state file, or starts empty if this device has never run. A brand
// new device has cursor 0 everywhere, so its first INBOX triggers a full SYNC.
func LoadState(path string) (*State, error) {
	st := &State{path: path, Cursors: map[int64]int64{}, DevSeqs: map[int64]int64{}}
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		st.startIncarnation()
		return st, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(b, st); err != nil {
		return nil, err
	}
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
func (s *State) Enqueue(m proto.SendMsg) proto.SendMsg {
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
func (s *State) Pending(conv int64) []proto.SendMsg {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []proto.SendMsg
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
func (s *State) Head(conv int64) (proto.SendMsg, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, m := range s.Outbox {
		if m.ConvID == conv {
			return m, true
		}
	}
	return proto.SendMsg{}, false
}

// Find returns a pending message by id (used to resend it after a "retry" error).
func (s *State) Find(id string) (proto.SendMsg, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, m := range s.Outbox {
		if m.ClientMsgID == id {
			return m, true
		}
	}
	return proto.SendMsg{}, false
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

// syncFile is the fsync Save uses; a test swaps it to see the order of calls or to fail one.
var syncFile = func(f *os.File) error { return f.Sync() }

// Save writes the file atomically and durably, the media chunk recipe (handbook ch05):
//
//	write temp → fsync temp → rename over the old file → fsync the directory
//
// The rename alone makes a crash leave either the old file or the new one, never half of each,
// but only for a process crash. After a power cut the kernel may not have written the temp
// file's bytes (fsync 1) or the rename itself (fsync 2), and the message the UI showed as
// pending would be gone. A failed fsync stops before the rename so the old file stays good.
func (s *State) Save() error {
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	s.mu.Lock()
	b, err := json.Marshal(s)
	s.mu.Unlock()
	if err != nil {
		return err
	}
	return saveDurably(s.path, b, 0o600)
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
	s.mu.Lock()
	b, err := json.Marshal(s)
	s.mu.Unlock()
	if err != nil {
		return err
	}
	return saveAtomic(s.path, b, 0o600, false)
}

// saveDurably replaces path with b: write temp → fsync → rename → fsync the directory. The mode
// is 0600 since ZL-M7: the state file holds the outbox (with E2EE ciphertext) and the key file
// holds private keys, neither of which other users on the machine should read.
func saveDurably(path string, b []byte, perm os.FileMode) error {
	return saveAtomic(path, b, perm, true)
}

// saveAtomic is the temp + rename replacement, with both fsyncs when durable.
func saveAtomic(path string, b []byte, perm os.FileMode, durable bool) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := writeSynced(tmp, b, perm, durable); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	if !durable {
		return nil
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return syncFile(d)
}

// writeSynced writes b to path, fsyncing it before closing when durable.
func writeSynced(path string, b []byte, perm os.FileMode, durable bool) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, perm)
	if err != nil {
		return err
	}
	if _, err := f.Write(b); err != nil {
		f.Close()
		return err
	}
	if durable {
		if err := syncFile(f); err != nil {
			f.Close()
			return err
		}
	}
	return f.Close()
}
