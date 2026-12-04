package reaction

import (
	"context"
	"fmt"

	"github.com/huydang/backend/internal/domain/reaction"
)

// Log answers GET /reacts/log (spec 2026-12-03-react-log-design): the rows of a chat's react log after
// a client's cursor. The client sums the rows itself, so the server keeps no totals; what makes this
// lossless is in the store (one snapshot, rows held back while an older transaction is open).
//
// since is the seq of the last row the client applied (0: none); limit is how many rows at most (0:
// reaction.LogMaxLimit, more than that is capped to it). A negative since or limit, no chat or no user
// is ErrBadRequest and never retried.
func (s *Service) Log(ctx context.Context, a reaction.Actor, conv, since int64, limit int) (reaction.LogPage, error) {
	if a.User == "" || conv <= 0 || since < 0 || limit < 0 {
		return reaction.LogPage{}, ErrBadRequest
	}
	if limit == 0 || limit > reaction.LogMaxLimit {
		limit = reaction.LogMaxLimit
	}
	page, err := s.d.Store.Log(ctx, a.User, conv, since, limit)
	if err != nil {
		return reaction.LogPage{}, fmt.Errorf("react log: %w", err)
	}
	return page, nil
}
