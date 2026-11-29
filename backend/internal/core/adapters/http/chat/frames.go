package chat

import (
	"errors"
	"net/http"

	"github.com/huydang/backend/internal/contract/proto"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/reaction"
)

// handleReacts serves the published react catalogue (REACTS).
func (rt *Handler) handleReacts(w http.ResponseWriter, r *http.Request) {
	user, device, ok := identity(r)
	if !ok {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	list, err := rt.cfg.Frames.Reacts(r.Context(), reaction.Actor{User: user, Device: device})
	switch {
	case errors.Is(err, appreaction.ErrBadRequest):
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	case err != nil:
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
		return
	}
	res := proto.ReactsResultMsg{Reacts: make([]proto.ReactMsg, len(list))}
	for i, x := range list {
		res.Reacts[i] = proto.ReactMsg{ReactID: x.ID, ReactKey: x.Key, Renderer: x.Renderer, StaticPath: x.StaticPath,
			AnimationPath: x.AnimationPath, SHA256: x.SHA256}
	}
	writeJSON(w, http.StatusOK, res)
}
