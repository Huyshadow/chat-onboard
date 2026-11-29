package reaction

import (
	"context"
	"errors"
	"fmt"

	"github.com/huydang/backend/internal/domain/reaction"
)

// ErrBadRequest: the request is malformed and will never succeed as sent.
var ErrBadRequest = errors.New("bad request")

// Deps are the ports the Service runs on.
type Deps struct {
	Store FrameStore
}

// Service is the react use case.
type Service struct{ d Deps }

// NewService builds a Service.
func NewService(d Deps) *Service { return &Service{d: d} }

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
