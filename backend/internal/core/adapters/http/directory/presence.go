package directory

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/huydang/backend/internal/contract/presence"
	"github.com/huydang/backend/internal/platform/httpx"
)

const (
	// maxPresenceUsers bounds one call: the app polls in chunks of this size.
	maxPresenceUsers = 100
	// maxPresenceName is the longest account name.
	maxPresenceName = 64
)

// PresenceReader is the session registry as this handler needs it; core/adapters/redis.Presence satisfies it.
type PresenceReader interface {
	Lookup(ctx context.Context, user string) ([]presence.Session, error)
}

// presence answers GET /presence?users=a,b,c with {"online": [...]}: the people, among those named, who share an
// active conversation with the caller and have a live session. Anyone else is dropped without a word, so a stranger
// and an offline person look the same. A failed lookup is an error, never an empty list, so the app keeps its last
// answer instead of showing everyone offline.
func (s *service) presence(w http.ResponseWriter, r *http.Request, user string) {
	if s.cfg.Presence == nil {
		fail(w, http.StatusServiceUnavailable, "unavailable")
		return
	}
	var names []string
	for _, raw := range strings.Split(r.URL.Query().Get("users"), ",") {
		name := strings.TrimSpace(raw)
		if name == "" || name == user {
			continue
		}
		if utf8.RuneCountInString(name) > maxPresenceName {
			fail(w, http.StatusBadRequest, "bad_request")
			return
		}
		names = append(names, name)
	}
	slices.Sort(names)
	names = slices.Compact(names)
	if len(names) > maxPresenceUsers {
		fail(w, http.StatusBadRequest, "bad_request")
		return
	}
	online := []string{}
	if len(names) > 0 {
		peers, err := s.cfg.Store.SharedActivePeers(r.Context(), user, names)
		if err != nil {
			internalErr(w, "shared peers", err)
			return
		}
		for _, peer := range peers {
			sessions, err := s.cfg.Presence.Lookup(r.Context(), peer)
			if err != nil {
				internalErr(w, "presence lookup", err)
				return
			}
			if len(sessions) > 0 {
				online = append(online, peer)
			}
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"online": online})
}
