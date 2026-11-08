// Package breaker is a circuit breaker (ZL-M6 WP5) for the two hops that call another process
// over HTTP: CS → core (edge ④) and core → owner core (edge ⑤).
//
// Without it, a core that hangs (frozen by `demo.sh freeze`, a GC pause, a full disk) costs every
// request routed to it the full 5s client timeout before the caller moves on: with two cores,
// half of all sends wait 5s. The breaker remembers: after Threshold consecutive failures it
// OPENS and callers skip that peer at once; after Cooldown it lets exactly ONE probe through
// (HALF-OPEN); the probe's success closes it, its failure opens it for another Cooldown.
//
//	closed ──Threshold failures──▶ open ──Cooldown──▶ half-open ──success──▶ closed
//	                                 ▲                    │
//	                                 └──────failure───────┘
//
// Only transport failures count (refused, reset, timeout). An HTTP answer, even 503 "retry",
// proves the peer is alive and responsive, so it closes the breaker; it is the 5s silence that
// the breaker exists to avoid.
package breaker

import (
	"sync"
	"time"
)

// State is where a breaker is in its cycle.
type State int

const (
	Closed   State = iota // calls go through
	Open                  // calls are refused until Cooldown has passed
	HalfOpen              // one probe is in flight; everyone else is refused
)

// Breaker guards one peer. Safe for concurrent use.
type Breaker struct {
	threshold int
	cooldown  time.Duration
	now       func() time.Time

	mu       sync.Mutex
	state    State
	failures int
	openedAt time.Time // when it opened, or when the current probe was let through
}

// New builds a closed breaker. now is the clock (time.Now outside tests).
func New(threshold int, cooldown time.Duration, now func() time.Time) *Breaker {
	return &Breaker{threshold: threshold, cooldown: cooldown, now: now}
}

// Allow reports whether a call may go to the peer now. In the open state, the first caller after
// Cooldown is allowed as the probe and moves the breaker to half-open.
func (b *Breaker) Allow() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	switch b.state {
	case Closed:
		return true
	case Open, HalfOpen:
		// In half-open the same rule lets a NEW probe through once the last one has been out for
		// a whole cooldown without reporting: a probe whose caller gave up (its request context
		// was cancelled) records neither Success nor Failure, and without this the breaker would
		// stay half-open, refusing every call, forever (found in the ZL-M6 review).
		if b.now().Sub(b.openedAt) >= b.cooldown {
			b.state, b.openedAt = HalfOpen, b.now()
			return true
		}
	}
	return false
}

// Success records an answer from the peer: the breaker closes and the failure count resets.
func (b *Breaker) Success() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.state, b.failures = Closed, 0
}

// Failure records a transport failure. Threshold in a row open a closed breaker; a failed probe
// reopens a half-open one for another Cooldown.
func (b *Breaker) Failure() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.failures++
	if b.state == HalfOpen || b.failures >= b.threshold {
		b.state, b.openedAt = Open, b.now()
	}
}

// State reports the current state (tests and logs).
func (b *Breaker) State() State {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.state
}

// Defaults used by the CS and the router.
const (
	DefaultThreshold = 3
	DefaultCooldown  = 2 * time.Second
)

// Set holds one breaker per peer key (a base URL), created on first use.
type Set struct {
	threshold int
	cooldown  time.Duration
	now       func() time.Time

	mu sync.Mutex
	m  map[string]*Breaker
}

// NewSet builds an empty set whose breakers share the given settings.
func NewSet(threshold int, cooldown time.Duration, now func() time.Time) *Set {
	return &Set{threshold: threshold, cooldown: cooldown, now: now, m: map[string]*Breaker{}}
}

// For returns key's breaker.
func (s *Set) For(key string) *Breaker {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, ok := s.m[key]
	if !ok {
		b = New(s.threshold, s.cooldown, s.now)
		s.m[key] = b
	}
	return b
}
