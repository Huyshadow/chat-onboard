package chat

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/huydang/backend/internal/contract/proto"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/httpx"
)

// ReactsConfig is what the catalogue handler needs.
type ReactsConfig struct {
	Catalogue *appreaction.CatalogueService
	// Custom serves POST /reacts/custom and DELETE /reacts/{key}; nil leaves them unrouted.
	Custom *appreaction.CustomService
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
var ReactsRoutes = []string{"GET /reacts", "GET /reacts/{key}", "POST /reacts/custom", "DELETE /reacts/{key}"}

// Handler routes the endpoints.
func (h *ReactsHandler) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /reacts", h.handleList)
	mux.HandleFunc("GET /reacts/{key}", h.handleByKey)
	if h.cfg.Custom != nil {
		mux.HandleFunc("POST /reacts/custom", h.handleCustom)
		mux.HandleFunc("DELETE /reacts/{key}", h.handleDelete)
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
