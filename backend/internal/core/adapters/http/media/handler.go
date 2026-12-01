// Package media is the media service's HTTP face (ZL-M3): five endpoints over the upload and
// download use cases. It decodes requests, takes the caller's identity from a verified token,
// and maps use-case errors to the status codes the clients already rely on.
//
//	POST /media                     {size, sha256, mime, name} → {media_id, chunk_size}
//	PUT  /media/{id}/chunks/{n}     raw bytes + X-Chunk-Sha256           → 204
//	GET  /media/{id}/status         {stored: base64 bitmap, size, complete}
//	POST /media/{id}/complete       whole-file sha256 check               → {media_id}
//	GET  /media/{id}                the file, with Range support (206 / 416)
package media

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"

	"github.com/huydang/backend/internal/contract/proto"
	appmedia "github.com/huydang/backend/internal/core/application/media"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/httpx"
)

const (
	// HeaderChunkSHA carries each chunk's sha256, so a corrupted chunk is caught (and resent
	// alone) right away instead of failing the whole-file check at the very end.
	HeaderChunkSHA = "X-Chunk-Sha256"

	// maxMeta caps the POST /media JSON body.
	maxMeta = 4096
)

// Config is what the handler needs.
type Config struct {
	Upload   *appmedia.UploadService
	Download *appmedia.DownloadService
	// AuthSecret, when set (ZL-M7 A9), makes identity come from a Bearer device token only and
	// ignores X-Chat-User, which the client sets itself. Clients call /media directly, not
	// through a CS, so no CS can vouch for them: the token is the only proof of who they are.
	AuthSecret []byte
}

// Handler serves /media/*. It holds no state.
type Handler struct{ cfg Config }

// New builds the handler.
func New(cfg Config) *Handler { return &Handler{cfg: cfg} }

// Handler routes the five endpoints. GET /media/{id} also answers HEAD (the Go mux does that),
// which a video player uses to learn the size before fetching ranges.
func (h *Handler) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /media", h.handleCreate)
	mux.HandleFunc("PUT /media/{id}/chunks/{n}", h.handlePutChunk)
	mux.HandleFunc("GET /media/{id}/status", h.handleStatus)
	mux.HandleFunc("POST /media/{id}/complete", h.handleComplete)
	mux.HandleFunc("GET /media/{id}", h.handleGet)
	return mux
}

func (h *Handler) handleCreate(w http.ResponseWriter, r *http.Request) {
	c, ok := h.caller(w, r)
	if !ok {
		return
	}
	var in createReq
	if json.NewDecoder(io.LimitReader(r.Body, maxMeta)).Decode(&in) != nil {
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
		return
	}
	m, err := h.cfg.Upload.Init(r.Context(), c, appmedia.InitInput{Size: in.Size, SHA256: in.SHA256, Mime: in.Mime, Name: in.Name, Purpose: in.Purpose})
	if err != nil {
		answer(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, createResp{MediaID: m.ID, ChunkSize: m.ChunkSize})
}

func (h *Handler) handlePutChunk(w http.ResponseWriter, r *http.Request) {
	c, ok := h.caller(w, r)
	if !ok {
		return
	}
	n, err := strconv.Atoi(r.PathValue("n"))
	if err != nil {
		n = -1 // refused as a bad request, but only after "not found" had its say
	}
	if err := h.cfg.Upload.PutChunk(r.Context(), c, r.PathValue("id"), n, r.Header.Get(HeaderChunkSHA), r.Body); err != nil {
		answer(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) handleStatus(w http.ResponseWriter, r *http.Request) {
	c, ok := h.caller(w, r)
	if !ok {
		return
	}
	s, err := h.cfg.Upload.Status(r.Context(), c, r.PathValue("id"))
	if err != nil {
		answer(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, statusBody(s))
}

func (h *Handler) handleComplete(w http.ResponseWriter, r *http.Request) {
	c, ok := h.caller(w, r)
	if !ok {
		return
	}
	m, err := h.cfg.Upload.Complete(r.Context(), c, r.PathValue("id"))
	if err != nil {
		answer(w, err)
		return
	}
	doneUpload(w, m)
}

func (h *Handler) handleGet(w http.ResponseWriter, r *http.Request) {
	c, ok := h.caller(w, r)
	if !ok {
		return
	}
	d, err := h.cfg.Download.Open(r.Context(), c, r.PathValue("id"))
	if err != nil {
		answer(w, err)
		return
	}
	defer d.Body.Close()
	serve(w, r, d)
}

// caller reads who is asking, or writes the refusal and returns ok=false. Before ZL-M3 only the
// CS called the core, so the identity headers were set by trusted code; since ZL-M3 a client
// sends them itself, which is acceptable only on the trusting loopback demo. With a secret
// (ZL-M7 A9) the identity comes from the verified device token instead, and a missing or bad
// token is 401 with the existing code "forbidden".
func (h *Handler) caller(w http.ResponseWriter, r *http.Request) (appmedia.Caller, bool) {
	user, device, err := auth.Caller(h.cfg.AuthSecret, r)
	switch {
	case errors.Is(err, auth.ErrNoIdentity):
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
	case err != nil:
		fail(w, http.StatusUnauthorized, proto.CodeForbidden)
	}
	return appmedia.Caller{User: user, Device: device}, err == nil
}
