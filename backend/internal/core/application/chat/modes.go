package chat

import (
	"context"
	"sync"
	"time"
)

// offTTL is how long a core trusts "this conversation is NOT end-to-end encrypted" before asking
// Postgres again. "Encrypted" is cached forever because it can't be undone (postgres.EnableE2EE);
// "not encrypted" can turn into "encrypted" at any moment, so for up to offTTL after a switch a
// core may still accept a plaintext SEND. Clients that switched never send plaintext anyway; this
// only bounds how long an old client can, and since_seq tells every client where the line is.
const offTTL = 2 * time.Second

// modes caches each conversation's mode for the SEND check, so a plain conversation's SEND costs
// one extra query per offTTL, not one per message.
type modes struct {
	src EncryptionModes
	mu  sync.Mutex
	on  map[int64]bool
	off map[int64]time.Time // conv → when "off" was last read
}

func newModes(src EncryptionModes) *modes {
	return &modes{src: src, on: map[int64]bool{}, off: map[int64]time.Time{}}
}

// isE2EE answers from the cache or Postgres.
func (m *modes) isE2EE(ctx context.Context, conv int64) (bool, error) {
	m.mu.Lock()
	on, at := m.on[conv], m.off[conv]
	m.mu.Unlock()
	if on {
		return true, nil
	}
	if !at.IsZero() && time.Since(at) < offTTL {
		return false, nil
	}
	_, on, err := m.src.E2EESince(ctx, conv)
	if err != nil {
		return false, err
	}
	m.mu.Lock()
	if on {
		m.on[conv] = true
		delete(m.off, conv)
	} else {
		m.off[conv] = time.Now()
	}
	m.mu.Unlock()
	return on, nil
}
