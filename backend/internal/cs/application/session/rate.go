package session

import "time"

// Send rate limit defaults (ZL-M6 WP10): a person types far below 20 messages a second, and a
// burst of 40 lets a pasted list or an outbox replay after a reconnect through at once.
const (
	DefaultSendRate  = 20
	DefaultSendBurst = 40
)

// React rate limit defaults (v1/4, Ruling R3): a person taps far below 20 times a second, and a
// burst of 40 lets a flush of pending taps after a reconnect through at once. A tap costs one token,
// so a REACT batch of n costs n.
const (
	DefaultReactRate  = 20
	DefaultReactBurst = 40
)

// Bucket is a token bucket: it holds up to burst tokens, refills at rate per second, and each
// message of a SEND_BATCH (or each react frame) takes one. Owned by one session's reader goroutine, so it needs no lock.
type Bucket struct {
	rate, burst, tokens float64
	last                time.Time
	now                 func() time.Time
}

// NewBucket starts full: a fresh connection may send its saved outbox right away.
func NewBucket(rate float64, burst int, now func() time.Time) *Bucket {
	return &Bucket{rate: rate, burst: float64(burst), tokens: float64(burst), last: now(), now: now}
}

// TakeN spends n tokens at once, all or none (v1/2: a SEND_BATCH of n messages costs n). A batch
// that does not fit spends nothing and gets the wait until it would. A batch bigger than the whole
// burst only needs a full bucket (it could never pass otherwise) and leaves the bucket in debt, so
// the device still averages rate messages a second.
func (b *Bucket) TakeN(n int) (bool, time.Duration) {
	now := b.now()
	b.tokens = min(b.burst, b.tokens+now.Sub(b.last).Seconds()*b.rate)
	b.last = now
	need := min(float64(n), b.burst)
	if b.tokens >= need {
		b.tokens -= float64(n)
		return true, 0
	}
	return false, time.Duration((need - b.tokens) / b.rate * float64(time.Second))
}

// Take spends one token if there is one. Otherwise it reports how long until there will be,
// which the CS sends back as retry_after_ms so the client waits exactly that long, not guesses.
func (b *Bucket) Take() (bool, time.Duration) {
	now := b.now()
	b.tokens = min(b.burst, b.tokens+now.Sub(b.last).Seconds()*b.rate)
	b.last = now
	if b.tokens >= 1 {
		b.tokens--
		return true, 0
	}
	return false, time.Duration((1 - b.tokens) / b.rate * float64(time.Second))
}
