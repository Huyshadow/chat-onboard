package media

import (
	"encoding/base64"
	"errors"
	"log/slog"
	"net/http"

	"github.com/huydang/backend/internal/contract/proto"
	appmedia "github.com/huydang/backend/internal/core/application/media"
	"github.com/huydang/backend/internal/platform/httpx"
)

// createReq / createResp / statusResp are the JSON shapes of the contract.
type createReq struct {
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
	Mime   string `json:"mime"`
	Name   string `json:"name"`
	// Purpose "react" (v1/5) caps the size at proto.MaxReactBytes.
	Purpose string `json:"purpose,omitempty"`
}

type createResp struct {
	MediaID   string `json:"media_id"`
	ChunkSize int    `json:"chunk_size"`
}

type statusResp struct {
	Stored   string `json:"stored"`
	Size     int64  `json:"size"`
	Complete bool   `json:"complete"`
	State    string `json:"state,omitempty"` // ZL-M8 saga: processing, ready or rejected
}

func statusBody(s appmedia.Status) statusResp {
	return statusResp{Stored: base64.StdEncoding.EncodeToString(s.Bitmap), Size: s.Size, Complete: s.Complete, State: s.State}
}

// doneUpload answers a finished upload step with the upload's id, the one success body three handlers share.
func doneUpload(w http.ResponseWriter, m appmedia.Media) {
	httpx.WriteJSON(w, http.StatusOK, map[string]string{"media_id": m.ID})
}

// fail sends the same ErrorMsg shape as the chat API.
func fail(w http.ResponseWriter, status int, code string) {
	httpx.WriteJSON(w, status, proto.ErrorMsg{Code: code})
}

// retry logs an unexpected error and answers 503 "retry": the request may simply be resent.
func retry(w http.ResponseWriter, err error) {
	slog.Error("media request failed", "err", err)
	fail(w, http.StatusServiceUnavailable, proto.CodeRetry)
}

// answer maps a use-case error to the status the contract has always used. Anything it does not
// know is 503 "retry".
func answer(w http.ResponseWriter, err error) {
	var missing *appmedia.MissingChunkError
	switch {
	case errors.Is(err, appmedia.ErrNoMedia):
		fail(w, http.StatusNotFound, proto.CodeForbidden)
	case errors.Is(err, appmedia.ErrBadRequest), errors.Is(err, appmedia.ErrChunkBody):
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
	case errors.Is(err, appmedia.ErrTooLarge):
		fail(w, http.StatusRequestEntityTooLarge, proto.CodeBadRequest)
	case errors.Is(err, appmedia.ErrSizeMismatch), errors.Is(err, appmedia.ErrChunkRejected), errors.Is(err, appmedia.ErrHashMismatch):
		fail(w, http.StatusUnprocessableEntity, proto.CodeBadRequest)
	case errors.Is(err, appmedia.ErrIncomplete), errors.As(err, &missing):
		fail(w, http.StatusConflict, proto.CodeBadRequest)
	default:
		retry(w, err)
	}
}
