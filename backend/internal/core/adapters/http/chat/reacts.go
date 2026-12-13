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
	// Log serves GET /reacts/log; nil leaves it unrouted.
	Log *appreaction.Service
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
var ReactsRoutes = []string{"GET /reacts", "GET /reacts/{key}", "POST /reacts/custom", "DELETE /reacts/{key}", "GET /reacts/log"}

// Handler routes the endpoints.
func (h *ReactsHandler) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /reacts", h.handleList)
	mux.HandleFunc("GET /reacts/{key}", h.handleByKey)
	if h.cfg.Custom != nil {
		mux.HandleFunc("POST /reacts/custom", h.handleCustom)
		mux.HandleFunc("DELETE /reacts/{key}", h.handleDelete)
	}
	if h.cfg.Log != nil {
		mux.HandleFunc("GET /reacts/log", h.handleLog)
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

// handleLog serves GET /reacts/log?conv=&since=&limit= (react log, proto/reacts.go). 400 for a malformed or
// missing conv, since or limit (conv is required, since defaults to 0, limit to 500 and is capped at 500);
// 503 retry when the read fails. Otherwise 200 with the one response shape: its status is OK,
// RESYNC_REQUIRED or FORBIDDEN, and the rows are never null. Each read that reaches the handler counts in
// react_pulls by status, its response bytes in react_pull_bytes and its time in react_pull_ms (the names of
// the pull this replaced, so the dashboards keep working), and leaves one react.pull line (info when not
// OK, debug when OK) with the user as user_hash. A RESYNC_REQUIRED also leaves react.resync_required.
func (h *ReactsHandler) handleLog(w http.ResponseWriter, r *http.Request) {
	a, ok := h.caller(w, r)
	if !ok {
		return
	}
	start := time.Now()
	cw := &countingWriter{ResponseWriter: w}
	status := proto.ReactLogOK
	var conv, since int64
	rows, more := 0, false // what the answer carries
	defer func() {
		took := time.Since(start)
		metrics.ReactPulls.Add(status, 1)
		metrics.ReactPullBytes.Add(cw.n)
		metrics.ReactPullLatency.Observe(took)
		level := slog.LevelDebug
		if status != proto.ReactLogOK {
			level = slog.LevelInfo
		}
		slog.Log(r.Context(), level, "react.pull", "trace_id", trace.ID(trace.From(r.Context())),
			"user_hash", observability.UserHash(a.User), "conv", conv, "since", since, "rows", rows, "more", more,
			"bytes", cw.n, "status", status, "ms", took.Milliseconds())
	}()
	q := r.URL.Query()
	conv, err := optInt(q.Get("conv"))
	since, err2 := optInt(q.Get("since"))
	limit, err3 := optInt(q.Get("limit"))
	if q.Get("limit") == "" {
		limit = reaction.LogMaxLimit
	}
	if err != nil || err2 != nil || err3 != nil || q.Get("conv") == "" || conv <= 0 || since < 0 || limit <= 0 {
		status = proto.CodeBadRequest
		writeErr(cw, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	page, err := h.cfg.Log.Log(r.Context(), a, conv, since, int(min(limit, reaction.LogMaxLimit)))
	if err != nil {
		if !errors.Is(err, appreaction.ErrBadRequest) {
			slog.Error("react log failed", "user", a.User, "err", err)
		}
		status = logErrStatus(err)
		writeReactErr(cw, err)
		return
	}
	out := logToContract(page, a)
	status, rows, more = out.Status, len(out.Rows), out.More
	if status == proto.ReactLogResync {
		slog.InfoContext(r.Context(), "react.resync_required", "trace_id", trace.ID(trace.From(r.Context())),
			"user_hash", observability.UserHash(a.User), "conv", conv, "since", since,
			"log_start_seq", out.LogStartSeq, "last_seq", out.LastSeq)
	}
	httpx.WriteJSON(cw, http.StatusOK, out)
}

// logErrStatus names a failed log read for react_pulls: the error code the client sees.
func logErrStatus(err error) string {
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

// logToContract maps the use case's page to the wire's; the rows are never null.
func logToContract(p reaction.LogPage, reader reaction.Actor) proto.ReactLogResponse {
	status := p.Status
	if status == reaction.LogStatusOK {
		status = proto.ReactLogOK
	}
	out := proto.ReactLogResponse{Status: status, Rows: make([]proto.ReactLogRow, len(p.Rows)),
		LastSeq: p.LastSeq, LogStartSeq: p.LogStartSeq, More: p.More}
	for i, r := range p.Rows {
		out.Rows[i] = proto.ReactLogRow{Seq: r.Seq, Msg: r.ServerID, User: r.User, Key: r.Key, Op: r.Op.String(),
			Amount: r.Amount, At: r.At}
		// A clear-all can write intermediate rows with derived, longer IDs.
		// The original ID is on its final row, whose seq is also returned by ACK.
		if r.User == reader.User && r.Device == reader.Device && len(r.ClientReactID) <= reaction.MaxReactIdentifierBytes {
			out.Rows[i].ClientReactID = r.ClientReactID
		}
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
		Renderer: x.Renderer, StaticPath: x.StaticPath, SHA256: x.SHA256,
		Parts: make(map[string]proto.ReactPart, len(x.Parts))}
	for n, p := range x.Parts {
		out.Parts[n] = proto.ReactPart{MediaID: p.MediaID, SHA256: p.SHA256, Bytes: p.Bytes}
	}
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
