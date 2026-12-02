package chat

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/httpx"
	"github.com/huydang/backend/internal/platform/observability"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/platform/observability/trace"
)

// ReactsConfig is what the catalogue handler needs.
type ReactsConfig struct {
	Catalogue *appreaction.CatalogueService
	// Custom serves POST /reacts/custom and DELETE /reacts/{key}; nil leaves them unrouted.
	Custom *appreaction.CustomService
	// Pull serves POST /reacts/pull; nil leaves it unrouted.
	Pull *appreaction.Service
	// AuthSecret, when set, makes identity come from a Bearer device token only, like /difference.
	AuthSecret []byte
}

// ReactsHandler serves the v1 react catalogue on the core's public mux (spec §6.5, §8.14); see
// proto/reacts.go for the routes. It only reads (and, for custom reacts, writes) Postgres and the
// media blobs, so any core serves it.
type ReactsHandler struct{ cfg ReactsConfig }

// NewReacts builds the handler.
func NewReacts(cfg ReactsConfig) *ReactsHandler { return &ReactsHandler{cfg: cfg} }

// Routes are the method patterns the handler serves; the core's mux mounts each of them, so the
// CS-facing "POST /reacts" (the REACTS frame relay) still reaches the chat Handler.
var ReactsRoutes = []string{"GET /reacts", "GET /reacts/{key}", "POST /reacts/custom", "DELETE /reacts/{key}", "POST /reacts/pull"}

// Handler routes the endpoints.
func (h *ReactsHandler) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /reacts", h.handleList)
	mux.HandleFunc("GET /reacts/{key}", h.handleByKey)
	if h.cfg.Custom != nil {
		mux.HandleFunc("POST /reacts/custom", h.handleCustom)
		mux.HandleFunc("DELETE /reacts/{key}", h.handleDelete)
	}
	if h.cfg.Pull != nil {
		mux.HandleFunc("POST /reacts/pull", h.handlePull)
	}
	return withTrace(mux)
}

func (h *ReactsHandler) caller(w http.ResponseWriter, r *http.Request) (reaction.Actor, bool) {
	user, device, err := auth.Caller(h.cfg.AuthSecret, r)
	switch {
	case errors.Is(err, auth.ErrNoIdentity):
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
	case err != nil:
		writeErr(w, http.StatusUnauthorized, proto.CodeForbidden, "")
	}
	return reaction.Actor{User: user, Device: device}, err == nil
}

func (h *ReactsHandler) handleList(w http.ResponseWriter, r *http.Request) {
	a, ok := h.caller(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	since, err := optInt(q.Get("since_rev"))
	if err != nil {
		since = -1
	}
	var keys []string
	if k := q.Get("keys"); k != "" {
		keys = strings.Split(k, ",")
	}
	list, rev, err := h.cfg.Catalogue.List(r.Context(), a, since, keys)
	if err != nil {
		writeReactErr(w, err)
		return
	}
	out := proto.ReactCatalogue{Reacts: make([]proto.CatalogueReact, len(list)), Rev: rev}
	for i, x := range list {
		out.Reacts[i] = CatalogueReactToContract(x)
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *ReactsHandler) handleByKey(w http.ResponseWriter, r *http.Request) {
	a, ok := h.caller(w, r)
	if !ok {
		return
	}
	x, err := h.cfg.Catalogue.ByKey(r.Context(), a, r.PathValue("key"))
	if err != nil {
		writeReactErr(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, CatalogueReactToContract(x))
}

// maxPullBody bounds a pull request: 20 chats of 200 (msg, rev) pairs is about 150 KB.
const maxPullBody = 1 << 20

// handlePull serves POST /reacts/pull (spec §3, proto/reacts.go). 400 for a malformed body or a request
// over a limit (chats, snapshot chats, msgs, max); 503 retry when a read fails. Otherwise 200 with the
// one response shape: per chat its msgs, or a LOG_EXPIRED / FORBIDDEN status. Each pull that reaches the
// handler counts in react_pulls by status, its response bytes in react_pull_bytes and its time in react_pull_ms,
// and leaves one react.pull line (info when not OK, debug when OK) with the user as user_hash.
func (h *ReactsHandler) handlePull(w http.ResponseWriter, r *http.Request) {
	a, ok := h.caller(w, r)
	if !ok {
		return
	}
	start := time.Now()
	cw := &countingWriter{ResponseWriter: w}
	status := proto.ReactPullOK
	var in proto.ReactPullRequest
	answered := 0 // messages the answer carries
	defer func() {
		took := time.Since(start)
		metrics.ReactPulls.Add(status, 1)
		metrics.ReactPullBytes.Add(cw.n)
		metrics.ReactPullLatency.Observe(took)
		level := slog.LevelDebug
		if status != proto.ReactPullOK {
			level = slog.LevelInfo
		}
		asked := 0
		for _, c := range in.Chats {
			asked += len(c.Msgs)
		}
		slog.Log(r.Context(), level, "react.pull", "trace_id", trace.ID(trace.From(r.Context())),
			"user_hash", observability.UserHash(a.User), "msgs_asked", asked, "msgs_answered", answered,
			"bytes", cw.n, "status", status, "ms", took.Milliseconds())
	}()
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, maxPullBody)).Decode(&in) != nil ||
		(in.MaxBytes != 0 && (in.MaxBytes < 1024 || in.MaxBytes > 4096)) {
		status = proto.CodeBadRequest
		writeErr(cw, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	res, err := h.cfg.Pull.Pull(r.Context(), a, pullToDomain(in))
	if err != nil {
		if !errors.Is(err, appreaction.ErrBadRequest) {
			slog.Error("react pull failed", "user", a.User, "err", err)
		}
		status = pullErrStatus(err)
		writeReactErr(cw, err)
		return
	}
	out := pullToContract(res)
	for _, c := range out.Chats {
		answered += len(c.Msgs)
	}
	if in.MaxBytes == 0 {
		httpx.WriteJSON(cw, http.StatusOK, out)
		return
	}
	body, oversized := encodeReactPullPage(out, in.MaxBytes)
	if oversized {
		w.Header().Set("X-Chat-React-Oversized", "1")
	}
	// A byte-limited page may carry fewer messages than the use case read; msgs_answered is what the page carries.
	if paged := pageMsgs(body); paged >= 0 {
		answered = paged
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, _ = cw.Write(body)
}

// pageMsgs counts the messages in an encoded pull page, or -1 when the body does not decode.
func pageMsgs(body []byte) int {
	var page proto.ReactPullResponse
	if json.Unmarshal(body, &page) != nil {
		return -1
	}
	n := 0
	for _, c := range page.Chats {
		n += len(c.Msgs)
	}
	return n
}

// pullErrStatus names a failed pull for react_pulls: the error code the client sees.
func pullErrStatus(err error) string {
	switch {
	case errors.Is(err, appreaction.ErrBadRequest):
		return proto.CodeBadRequest
	case errors.Is(err, appreaction.ErrNoReact), errors.Is(err, appreaction.ErrNoUpload), errors.Is(err, appreaction.ErrNotOwner):
		return proto.CodeForbidden
	default:
		return proto.CodeRetry
	}
}

// countingWriter counts the body bytes a handler writes (react_pull_bytes).
type countingWriter struct {
	http.ResponseWriter
	n int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.ResponseWriter.Write(p)
	c.n += int64(n)
	return n, err
}

// pullToDomain maps the wire request to the use case's.
func pullToDomain(in proto.ReactPullRequest) reaction.PullRequest {
	out := reaction.PullRequest{Queue: in.Queue, Mode: in.Mode, Chats: make([]reaction.PullChat, len(in.Chats))}
	for i, c := range in.Chats {
		out.Chats[i] = reaction.PullChat{Conv: c.Conv, Active: c.Active, Since: c.Since, Max: c.Max, After: c.After, Anchor: c.Anchor,
			Msgs: make([]reaction.PullKnown, len(c.Msgs))}
		for j, k := range c.Msgs {
			out.Chats[i].Msgs[j] = reaction.PullKnown{Msg: k.Msg, Rev: k.Rev}
		}
	}
	return out
}

// pullToContract maps the use case's answer to the wire's: counts and mine are never null.
func pullToContract(res reaction.PullResult) proto.ReactPullResponse {
	out := proto.ReactPullResponse{Status: proto.ReactPullOK, SyncedAt: res.SyncedAt, Chats: make([]proto.PulledChat, len(res.Chats))}
	for i, c := range res.Chats {
		pc := proto.PulledChat{Conv: c.Conv, Status: c.Status}
		for _, m := range c.Msgs {
			pm := proto.PulledMsg{Msg: m.Msg, Rev: m.Rev, Counts: m.Counts, Mine: m.Mine, MineCounts: m.MineCounts}
			if pm.Counts == nil {
				pm.Counts = map[string]int{}
			}
			if pm.Mine == nil {
				pm.Mine = []string{}
			}
			if pm.MineCounts == nil {
				pm.MineCounts = map[string]int{}
			}
			for _, w := range m.Who {
				pm.Who = append(pm.Who, proto.WhoEntry{User: w.User, Emoji: w.Emoji, Count: w.Count, ReactedAt: w.ReactedAt})
			}
			pc.Msgs = append(pc.Msgs, pm)
		}
		if l := c.LatestOnMine; l != nil {
			pc.LatestOnMine = &proto.LatestOnMine{Msg: l.Msg, User: l.User, Emoji: l.Emoji, ReactedAt: l.ReactedAt}
		}
		out.Chats[i] = pc
	}
	return out
}

func (h *ReactsHandler) handleCustom(w http.ResponseWriter, r *http.Request) {
	a, ok := h.caller(w, r)
	if !ok {
		return
	}
	var in proto.CustomReactRequest
	if json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(&in) != nil {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	res, err := h.cfg.Custom.Create(r.Context(), a, appreaction.CustomInput{MediaID: in.MediaID, Name: in.Name,
		ReplacesKey: in.ReplacesKey, StillMediaID: in.StillMediaID})
	if err != nil {
		writeReactErr(w, err)
		return
	}
	if res.Rejected != "" {
		httpx.WriteJSON(w, http.StatusUnprocessableEntity, proto.CustomReactResult{Status: proto.ReactStatusRejected, Error: res.Rejected})
		return
	}
	react := CatalogueReactToContract(res.React)
	httpx.WriteJSON(w, http.StatusOK, proto.CustomReactResult{Status: proto.ReactStatusReady,
		ReactKey: react.ReactKey, Rev: react.Rev, React: &react})
}

func (h *ReactsHandler) handleDelete(w http.ResponseWriter, r *http.Request) {
	a, ok := h.caller(w, r)
	if !ok {
		return
	}
	if err := h.cfg.Custom.Delete(r.Context(), a, r.PathValue("key")); err != nil {
		writeReactErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// CatalogueReactToContract maps one catalogue react to its wire shape.
func CatalogueReactToContract(x appreaction.React) proto.CatalogueReact {
	out := proto.CatalogueReact{ReactKey: x.Key, ReactID: x.ID, Name: x.Name, Rev: x.Rev, Deleted: x.Deleted,
		Renderer: x.Renderer, StaticPath: x.StaticPath, SHA256: x.SHA256}
	if x.OwnerID != "" {
		owner := x.OwnerID
		out.OwnerID = &owner
	}
	if x.AnimationPath != "" {
		anim := x.AnimationPath
		out.AnimationPath = &anim
	}
	return out
}

// writeReactErr maps a catalogue error to its status.
func writeReactErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, appreaction.ErrBadRequest):
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
	case errors.Is(err, appreaction.ErrNoReact), errors.Is(err, appreaction.ErrNoUpload):
		writeErr(w, http.StatusNotFound, proto.CodeForbidden, "")
	case errors.Is(err, appreaction.ErrNotOwner):
		writeErr(w, http.StatusForbidden, proto.CodeForbidden, "")
	default:
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
	}
}
