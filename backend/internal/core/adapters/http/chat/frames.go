package chat

import (
	"errors"
	"log/slog"
	"net/http"

	"github.com/huydang/backend/internal/contract/proto"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/platform/httpx"
)

// handleFrameOp serves a FRAME_SELECT or FRAME_REMOVE (RF-1). Any core may take it: the op is
// decided under the message row's lock and numbered by the conversation's event counter, so it
// needs no partition owner. A decided op is 200 with an ack or a reject; only a malformed op
// (400) or a failure to decide (503, the client resends the same op_id) is an HTTP error.
func (rt *Handler) handleFrameOp(w http.ResponseWriter, r *http.Request) {
	user, device, ok := identity(r)
	var in proto.FrameOpRequest
	if !ok || httpx.DecodeBody(r, &in) != nil {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, in.Op.OpID)
		return
	}
	op := FrameOpToDomain(in)
	d, err := rt.cfg.Frames.Apply(r.Context(), reaction.Actor{User: user, Device: device}, op)
	switch {
	case errors.Is(err, appreaction.ErrBadRequest):
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, op.OpID)
		return
	case err != nil:
		slog.Error("frame op failed", "conv", op.Conv, "seq", op.Seq, "err", err)
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, op.OpID)
		return
	}
	writeJSON(w, http.StatusOK, FrameReplyToContract(op, d))
}

// handleEvents serves an EVENT_SYNC page.
func (rt *Handler) handleEvents(w http.ResponseWriter, r *http.Request) {
	user, device, ok := identity(r)
	var in proto.EventSyncMsg
	if !ok || httpx.DecodeBody(r, &in) != nil {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	page, err := rt.cfg.Frames.EventsAfter(r.Context(), reaction.Actor{User: user, Device: device},
		in.ConvID, in.AfterEventSeq, in.ThroughEventSeq, in.Limit)
	switch {
	case errors.Is(err, appreaction.ErrBadRequest):
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	case errors.Is(err, appreaction.ErrForbidden):
		writeErr(w, http.StatusForbidden, proto.CodeForbidden, "")
		return
	case err != nil:
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
		return
	}
	res := proto.EventSyncResultMsg{ConvID: in.ConvID, Events: make([]proto.EventMsg, len(page.Events)),
		HighWater: page.HighWater, HasMore: page.HasMore}
	for i, e := range page.Events {
		res.Events[i] = EventToContract(e)
	}
	writeJSON(w, http.StatusOK, res)
}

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

// FrameOpToDomain maps a frame op request to the domain op.
func FrameOpToDomain(in proto.FrameOpRequest) reaction.FrameOp {
	op := reaction.FrameOp{Kind: reaction.OpSelect, OpID: in.Op.OpID, Conv: in.Op.ConvID, Seq: in.Op.MessageSeq,
		ReactID: in.Op.FrameAssetID, BaseRevision: in.Op.BaseRevision}
	if in.Remove {
		op.Kind = reaction.OpRemove
	}
	return op
}

// FrameReplyToContract maps a decision to FRAME_ACK (APPLIED, NOOP) or FRAME_REJECT. CONFLICT and an
// owner's FORBIDDEN carry the frame now; the other refusals carry nothing.
func FrameReplyToContract(op reaction.FrameOp, d reaction.Decision) proto.FrameOpReply {
	switch d.Code {
	case reaction.Applied, reaction.Noop:
		return proto.FrameOpReply{Ack: &proto.FrameAckMsg{OpID: op.OpID, Outcome: string(d.Code), ConvID: op.Conv,
			MessageSeq: op.Seq, EventSeq: d.EventSeq, FrameAssetID: reactOf(d.Frame), FrameRevision: d.Revision}}
	}
	rej := &proto.FrameRejectMsg{OpID: op.OpID, Code: string(d.Code)}
	if d.Code == reaction.Conflict || (d.Code == reaction.Forbidden && (d.Frame != nil || d.Revision > 0)) {
		rej.Current = &proto.FrameCurrent{FrameAssetID: reactOf(d.Frame), FrameRevision: d.Revision}
	}
	return proto.FrameOpReply{Reject: rej}
}

// EventToContract maps an observation event to its wire form.
func EventToContract(e reaction.Event) proto.EventMsg {
	var react *string
	if e.ReactID != "" {
		react = &e.ReactID
	}
	return proto.EventMsg{ConvID: e.Conv, EventSeq: e.EventSeq, Kind: e.Kind, MessageSeq: e.MessageSeq,
		ActorUser: e.ActorUser, ActorDevice: e.ActorDevice, OpID: e.OpID, FrameAssetID: react,
		FrameRevision: e.Revision, IsNoop: e.Noop}
}

func reactOf(f *reaction.Frame) *string {
	if f == nil {
		return nil
	}
	id := f.ReactID
	return &id
}
