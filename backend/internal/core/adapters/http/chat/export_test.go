package chat

import "time"

// Private rules the external tests pin directly.
var (
	StatusFor      = statusFor
	ErrorFromOwner = errorFromOwner
	PageByBytes    = pageByBytes
	ValidSend      = validSend
)

// Limits of validSend, so a test can build the exact boundary value.
const (
	MaxClientID = maxClientID
	MaxSealed   = maxSealed
)

// The getDifference limiter, for its sweep test.
var NewUserLimiter = newUserLimiter

// Buckets is how many users the limiter holds a bucket for.
func (l *userLimiter) Buckets() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.buckets)
}

// Take is take, for the external tests.
func (l *userLimiter) Take(user string) (bool, time.Duration) { return l.take(user) }
