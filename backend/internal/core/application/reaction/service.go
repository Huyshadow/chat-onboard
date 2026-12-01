package reaction

import (
	"context"
	"errors"
	"fmt"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

// ErrBadRequest: the request is malformed and will never succeed as sent.
var ErrBadRequest = errors.New("bad request")

// Deps are the ports the Service runs on. Fanout may be nil (no fast fan-out, the outbox only).
type Deps struct {
	Store  FrameStore
	Fanout ReactScheduler
}

// Service is the react use case.
type Service struct{ d Deps }

// NewService builds a Service.
func NewService(d Deps) *Service { return &Service{d: d} }

// ApplyBatch decides a REACT batch under the messages' locks and commits what the rules say. The
// answer has one result per item. After the commit, the react updates of the applied items (not
// the replayed or rejected ones) go to fan-out in the batch's order, never before, so no one sees
// a count that could still roll back. A batch with no items, more than reaction.MaxBatch, or a
// malformed item is ErrBadRequest and nothing is decided.
func (s *Service) ApplyBatch(ctx context.Context, a reaction.Actor, conv int64, items []reaction.Item) ([]reaction.ItemResult, error) {
	if a.User == "" || a.Device == "" || conv <= 0 || len(items) == 0 || len(items) > reaction.MaxBatch {
		return nil, ErrBadRequest
	}
	for _, it := range items {
		if !it.Valid() {
			return nil, ErrBadRequest
		}
	}
	res, err := s.d.Store.ApplyBatch(ctx, a, conv, items)
	if err != nil {
		return nil, fmt.Errorf("apply react batch: %w", err)
	}
	if s.d.Fanout != nil {
		var pushes []chat.ReactPush
		for _, r := range res {
			if r.Status == reaction.StatusOK && !r.Replay {
				pushes = append(pushes, PushOf(a, conv, r))
			}
		}
		if len(pushes) > 0 {
			s.d.Fanout.ScheduleReact(ctx, pushes...)
		}
	}
	return res, nil
}

// PushOf is the react update an applied item wrote: the message's full set at its rev, the tap that
// wrote it, and every member's pts.
func PushOf(a reaction.Actor, conv int64, r reaction.ItemResult) chat.ReactPush {
	return chat.ReactPush{ConvID: conv, Pts: r.Pts, React: chat.ReactUpdate{
		ServerID: r.Item.ServerID, Rev: r.Rev, Rows: r.Set,
		Op: &chat.ReactOpInfo{User: a.User, Device: a.Device, ClientReactID: r.ClientReactID, ReactKey: r.Item.ReactKey,
			Op: r.Item.Op.String(), Effect: r.Item.Effect, Rev: r.Rev}}}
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
