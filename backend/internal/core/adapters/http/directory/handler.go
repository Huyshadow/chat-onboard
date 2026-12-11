// Package directory is the HTTP half of "New chat": find a person, start a conversation, and read
// the conversation list with its titles, and who among the people they chat with is online. It rides on the auth service's listener and the same
// short-lived access token as /media and /keys, so a caller is who the token says and nothing in
// the body or the query can name someone else.
package directory

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/httpx"
)

const (
	// maxBody bounds a create request: 100 members of 64 characters is about 7 KB.
	maxBody = 16 << 10
	// minQuery is the shortest search: one character would name a fifth of the directory.
	minQuery = 2
	// maxQuery is the longest search; an account name is at most 64.
	maxQuery = 64
	// defaultHits is the page of a search without a limit.
	defaultHits = 5
)

// Config wires the handler. Now defaults to time.Now. Presence may be nil: /presence then answers 503.
type Config struct {
	Store    *postgres.Pool
	Secret   []byte
	Now      func() time.Time
	Presence PresenceReader
}

type service struct{ cfg Config }

// New routes the four endpoints; the method is part of the pattern, so anything else gets 405.
func New(cfg Config) http.Handler {
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	s := &service{cfg: cfg}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /users/search", s.authed(s.search))
	mux.HandleFunc("GET /conversations", s.authed(s.list))
	mux.HandleFunc("POST /conversations", s.authed(s.create))
	mux.HandleFunc("GET /presence", s.authed(s.presence))
	return mux
}

func fail(w http.ResponseWriter, status int, code string) {
	httpx.WriteJSON(w, status, map[string]string{"error": code})
}

// authed verifies the access token and hands the handler the user it names. Every refusal is the
// same session_ended the auth endpoints use, which clients already read as "sign in again".
func (s *service) authed(next func(w http.ResponseWriter, r *http.Request, user string)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		c, err := auth.Verify(s.cfg.Secret, auth.Bearer(r), s.cfg.Now())
		if err != nil {
			fail(w, http.StatusUnauthorized, "session_ended")
			return
		}
		next(w, r, c.Sub)
	}
}

func internalErr(w http.ResponseWriter, what string, err error) {
	slog.Error("directory: "+what, "err", err)
	fail(w, http.StatusInternalServerError, "internal")
}

type userOut struct {
	ID          string `json:"id"`
	DisplayName string `json:"display_name"`
}

// search answers GET /users/search?q=&limit=: a few ranked hits and how many matched in all, so a
// client can say "Top 5 of 38" and ask the person to type more instead of paging a list.
func (s *service) search(w http.ResponseWriter, r *http.Request, user string) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if n := utf8.RuneCountInString(q); n < minQuery || n > maxQuery {
		fail(w, http.StatusBadRequest, "bad_request")
		return
	}
	limit := defaultHits
	if raw := r.URL.Query().Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 {
			fail(w, http.StatusBadRequest, "bad_request")
			return
		}
		limit = n
	}
	hits, total, err := s.cfg.Store.SearchUsers(r.Context(), user, q, limit)
	if err != nil {
		internalErr(w, "search users", err)
		return
	}
	out := make([]userOut, len(hits))
	for i, h := range hits {
		out[i] = userOut{ID: h.ID, DisplayName: h.DisplayName}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"users": out, "total": total})
}

type createReq struct {
	Kind    string   `json:"kind"`
	Title   string   `json:"title"`
	Members []string `json:"members"`
}

type createdOut struct {
	ConvID  int64  `json:"conv_id"`
	Kind    string `json:"kind"`
	Title   string `json:"title,omitempty"`
	Created bool   `json:"created"`
}

// create answers POST /conversations. 201 is a conversation that did not exist; 200 is the direct
// chat of that pair, opened rather than duplicated. The creator is the token's user.
func (s *service) create(w http.ResponseWriter, r *http.Request, user string) {
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	var req createReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		fail(w, http.StatusBadRequest, "bad_request")
		return
	}
	got, err := s.cfg.Store.CreateConversation(r.Context(), postgres.NewConversation{Creator: user, Kind: req.Kind, Title: req.Title, Members: req.Members})
	switch {
	case errors.Is(err, postgres.ErrBadMembers), errors.Is(err, postgres.ErrBadTitle):
		fail(w, http.StatusBadRequest, "bad_request")
		return
	case errors.Is(err, postgres.ErrUnknownMember):
		fail(w, http.StatusNotFound, "unknown_member")
		return
	case err != nil:
		internalErr(w, "create conversation", err)
		return
	}
	status := http.StatusOK
	if got.Created {
		status = http.StatusCreated
	}
	httpx.WriteJSON(w, status, createdOut{ConvID: got.ConvID, Kind: got.Kind, Title: got.Title, Created: got.Created})
}

type listItem struct {
	ConvID      int64     `json:"conv_id"`
	Kind        string    `json:"kind"`
	Title       *string   `json:"title"`
	Peer        *string   `json:"peer"`
	MemberCount int       `json:"member_count"`
	Members     []userOut `json:"members"`
}

// list answers GET /conversations: the caller's conversations with what to call each one and who is in it.
func (s *service) list(w http.ResponseWriter, r *http.Request, user string) {
	rows, err := s.cfg.Store.ListConversations(r.Context(), user)
	if err != nil {
		internalErr(w, "list conversations", err)
		return
	}
	out := make([]listItem, len(rows))
	for i, c := range rows {
		members := make([]userOut, len(c.Members))
		for j, m := range c.Members {
			members[j] = userOut{ID: m.ID, DisplayName: m.DisplayName}
		}
		out[i] = listItem{ConvID: c.ConvID, Kind: c.Kind, Title: c.Title, Peer: c.Peer, MemberCount: c.MemberCount, Members: members}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"conversations": out})
}
