package session

import "sync"

// CursorKey names one coalescing slot: a DELIVERED or a READ for one conversation.
type CursorKey struct {
	Path string
	Conv int64
}

// CursorResult says what Add did with an update.
type CursorResult int

const (
	// CursorDropped: the session is already over, so the update was discarded.
	CursorDropped CursorResult = iota
	// CursorFull: a new key would have exceeded the capacity. The caller cuts the client.
	CursorFull
	// CursorQueued: the update is waiting for the flusher that is already running.
	CursorQueued
	// CursorStart: no flusher was running; the caller starts one.
	CursorStart
)

// Cursors holds one socket's cursor updates (DELIVERED, READ) waiting for its flusher, coalesced
// to the highest seq per (endpoint, conversation). flushing is true while the flusher runs.
//
// Found by `chat sim` at 1000 users: relayed in line, a busy group member's DELIVERED (one per
// conversation every 300ms) and READ calls sat in front of its SENDs. Both frames have no reply
// and the core max-merges them, so neither their order nor the values in between matter: only
// the highest seq per conversation is kept and sent. Distinct keys have a fixed capacity, the same
// as the socket's outbox; overflow is reported so arbitrary conversation IDs cannot grow a queue
// while a core is slow.
type Cursors struct {
	mu       sync.Mutex
	pending  map[CursorKey]int64
	flushing bool
	capacity int
}

// NewCursors makes an empty queue that holds at most capacity distinct keys.
func NewCursors(capacity int) *Cursors {
	return &Cursors{capacity: capacity}
}

// Add records that the device has seen conv up to upTo. dead reports whether the session is over;
// it is evaluated while the lock is held, so a close that clears the queue cannot interleave with
// an Add that was already past its check.
func (c *Cursors) Add(k CursorKey, upTo int64, dead func() bool) CursorResult {
	c.mu.Lock()
	if dead() {
		c.mu.Unlock()
		return CursorDropped
	}
	if c.pending == nil {
		c.pending = map[CursorKey]int64{}
	}
	v, ok := c.pending[k]
	if !ok && len(c.pending) >= c.capacity {
		c.mu.Unlock()
		return CursorFull
	}
	if !ok || upTo > v {
		c.pending[k] = upTo
	}
	start := !c.flushing
	c.flushing = true
	c.mu.Unlock()
	if start {
		return CursorStart
	}
	return CursorQueued
}

// Take hands the flusher everything waiting and empties the queue. It returns nil when the flusher
// should stop: the session is over (what was waiting is discarded) or nothing is left. In both
// cases the flusher is no longer running, so the next Add starts a new one.
func (c *Cursors) Take(dead func() bool) map[CursorKey]int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	if dead() {
		c.pending = nil
		c.flushing = false
		return nil
	}
	batch := c.pending
	c.pending = nil
	if len(batch) == 0 {
		c.flushing = false
		return nil
	}
	return batch
}

// Clear discards everything waiting. A closing session calls it so pending cursor work is dropped
// rather than sent for a socket that can no longer consume replies.
func (c *Cursors) Clear() {
	c.mu.Lock()
	c.pending = nil
	c.mu.Unlock()
}

// Len reports how many distinct keys are waiting.
func (c *Cursors) Len() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.pending)
}

// Pending reports the highest seq waiting for k.
func (c *Cursors) Pending(k CursorKey) (int64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, ok := c.pending[k]
	return v, ok
}
