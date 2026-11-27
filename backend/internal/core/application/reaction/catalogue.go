package reaction

import (
	"context"
	"errors"
	"fmt"

	"github.com/huydang/backend/internal/domain/reaction"
)

// ErrNoReact means the caller cannot see a react by that key: it does not exist, or it is someone
// else's custom react that no conversation of the caller uses. The two are one answer (§8.14).
var ErrNoReact = errors.New("reaction: no such react")

// MaxCatalogueKeys caps the extra keys one catalogue call may ask about.
const MaxCatalogueKeys = 500

// CatalogueStore is the v1 react catalogue (spec §6.5, §8.14). Each react is shown as its newest
// version, with Deleted set when that version is not published.
type CatalogueStore interface {
	// Catalogue lists the builtins, the caller's own reacts, and those of keys the caller can see
	// (used in one of their active conversations), changed after sinceRev; with sinceRev 0 the
	// deleted ones are left out. rev is the cursor for the next call (sinceRev when nothing changed).
	Catalogue(ctx context.Context, user string, sinceRev int64, keys []string) (list []React, rev int64, err error)
	// ReactByKey returns the newest version of key when the caller may see it (owner, builtin, or
	// used on a message in one of their active conversations), else ErrNoReact.
	ReactByKey(ctx context.Context, user, key string) (React, error)
}

// CatalogueService serves the catalogue to signed-in devices (GET /reacts, GET /reacts/{key}).
type CatalogueService struct{ store CatalogueStore }

// NewCatalogueService builds the use case over its store.
func NewCatalogueService(store CatalogueStore) *CatalogueService {
	return &CatalogueService{store: store}
}

// List answers GET /reacts?since_rev=&keys=. Keys are the custom reacts of other users that the
// client already stores, so a replace or delete of one reaches it too (review focus 4).
func (s *CatalogueService) List(ctx context.Context, a reaction.Actor, sinceRev int64, keys []string) ([]React, int64, error) {
	if a.User == "" || sinceRev < 0 || len(keys) > MaxCatalogueKeys {
		return nil, 0, ErrBadRequest
	}
	list, rev, err := s.store.Catalogue(ctx, a.User, sinceRev, keys)
	if err != nil {
		return nil, 0, fmt.Errorf("catalogue: %w", err)
	}
	return list, rev, nil
}

// ByKey answers GET /reacts/{key}: the unknown-key lookup.
func (s *CatalogueService) ByKey(ctx context.Context, a reaction.Actor, key string) (React, error) {
	if a.User == "" || key == "" || len(key) > 64 {
		return React{}, ErrBadRequest
	}
	return s.store.ReactByKey(ctx, a.User, key)
}

// ErrNotOwner means the react exists but belongs to someone else: only its owner may replace or
// delete it.
var ErrNotOwner = errors.New("reaction: not the react's owner")
