package reaction

import (
	"context"
	"errors"
	"fmt"

	"github.com/huydang/backend/internal/domain/reaction"
)

// ErrBadRequest: the op or the request is malformed and will never succeed as sent.
var ErrBadRequest = errors.New("bad request")

// ErrForbidden: the caller is not a member of the conversation (EventsAfter). A refused react op
// is not an error: it is a Decision with code FORBIDDEN, answered as REACT_REJECT.
var ErrForbidden = errors.New("forbidden")

// PageSize is the default and the largest EventsAfter page (proto.EventSyncPageSize).
const PageSize = 200

// Deps are the ports the Service runs on. Events may be nil (no fast fan-out, the outbox only).
type Deps struct {
	Store  FrameStore
	Events EventScheduler
}

// Service is the react op and event catch-up use case.
type Service struct{ d Deps }

// NewService builds a Service.
func NewService(d Deps) *Service { return &Service{d: d} }

// Apply decides op under the message's lock and commits what Decide says. The answer is the
// Decision either way: APPLIED/NOOP become REACT_ACK, the rest REACT_REJECT. A committed event is
// handed to fan-out after the commit, never before, so no one sees a count that could still roll
// back. A no-op is logged but never fanned out: nothing changed for anyone else.
func (s *Service) Apply(ctx context.Context, a reaction.Actor, op reaction.ReactOp) (reaction.Decision, error) {
	if !op.Valid() || a.User == "" || a.Device == "" {
		return reaction.Decision{}, ErrBadRequest
	}
	d, ev, err := s.d.Store.Apply(ctx, a, op, func(st reaction.ReactState) reaction.Decision {
		return reaction.Decide(st, op)
	})
	if err != nil {
		return reaction.Decision{}, fmt.Errorf("apply react op: %w", err)
	}
	if ev != nil && s.d.Events != nil {
		s.d.Events.ScheduleEvent(ctx, *ev)
	}
	return d, nil
}

// EventPage is one page of a conversation's events.
type EventPage struct {
	Events    []reaction.Event
	HighWater int64
	HasMore   bool
	// PrunedThrough (RC-30) is set when the events right after `after` were pruned: the page starts
	// past it, and the caller has to reload reactions from message SYNC instead.
	PrunedThrough int64
}

// EventsAfter returns the events of conv after `after`, up to `through` (0 = the current high
// water), at most limit (0 or more than PageSize = PageSize). Only members may read them.
func (s *Service) EventsAfter(ctx context.Context, a reaction.Actor, conv, after, through int64, limit int) (EventPage, error) {
	if conv <= 0 || after < 0 || through < 0 {
		return EventPage{}, ErrBadRequest
	}
	ok, err := s.d.Store.IsMember(ctx, conv, a.User)
	if err != nil {
		return EventPage{}, fmt.Errorf("membership: %w", err)
	}
	if !ok {
		return EventPage{}, ErrForbidden
	}
	if limit <= 0 || limit > PageSize {
		limit = PageSize
	}
	evs, high, pruned, err := s.d.Store.EventsAfter(ctx, conv, after, through, limit+1)
	if err != nil {
		return EventPage{}, fmt.Errorf("events after %d: %w", after, err)
	}
	page := EventPage{Events: evs, HighWater: high}
	if after < pruned {
		page.PrunedThrough = pruned
	}
	if len(evs) > limit {
		page.Events, page.HasMore = evs[:limit], true
	}
	return page, nil
}

// Reacts returns the published react catalogue. Any signed-in device may read it.
func (s *Service) Reacts(ctx context.Context, a reaction.Actor) ([]React, error) {
	if a.User == "" || a.Device == "" {
		return nil, ErrBadRequest
	}
	list, err := s.d.Store.Reacts(ctx)
	if err != nil {
		return nil, fmt.Errorf("reacts: %w", err)
	}
	return list, nil
}
