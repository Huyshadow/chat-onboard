package reaction

import (
	"context"
	"fmt"
	"time"

	"github.com/huydang/backend/internal/domain/reaction"
)

// Pull answers POST /reacts/pull (spec §3): the reactions of the messages a client asks about, by
// reaction_rev. It reads the clock FIRST and answers that time as synced_at, so everything the answer
// holds is at least as new as it, and a client that sends it back as `since` misses nothing newer.
// The limits (reaction.PullRequest.Valid) are checked before anything is read; a request over one is
// ErrBadRequest and never retried.
func (s *Service) Pull(ctx context.Context, a reaction.Actor, req reaction.PullRequest) (reaction.PullResult, error) {
	if a.User == "" || req.Valid() != nil {
		return reaction.PullResult{}, ErrBadRequest
	}
	now := time.Now
	if s.d.Now != nil {
		now = s.d.Now
	}
	at := now().UTC()
	chats, err := s.d.Store.Pull(ctx, a.User, at, req)
	if err != nil {
		return reaction.PullResult{}, fmt.Errorf("react pull: %w", err)
	}
	return reaction.PullResult{SyncedAt: at, Chats: chats}, nil
}
