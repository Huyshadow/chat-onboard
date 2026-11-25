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

// handleFrameOp serves a REACT_ADD or REACT_CLEAR (MR-1). Any core may take it: the op is
// decided under the message row's lock and numbered by the conversation's event counter, so it
// needs no partition owner. A decided op is 200 with an ack or a reject; only a malformed op
// (400) or a failure to decide (503, the client resends the same op_id) is an HTTP error.
func (rt *Handler) handleFrameOp(w http.ResponseWriter, r *http.Request) {
	user, device, ok := identity(r)
	var in proto.ReactOpRequest
	if !ok || httpx.DecodeBody(r, &in) != nil {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, in.Op.OpID)
		return
	}
	op := ReactOpToDomain(in)
	d, err := rt.cfg.Frames.Apply(r.Context(), reaction.Actor{User: user, Device: device}, op)
	switch {
	case errors.Is(err, appreaction.ErrBadRequest):
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, op.OpID)
		return
	case err != nil:
		slog.Error("react op failed", "conv", op.Conv, "seq", op.Seq, "err", err)
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, op.OpID)
		return
	}
	writeJSON(w, http.StatusOK, ReactReplyToContract(op, d))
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
		HighWater: page.HighWater, HasMore: page.HasMore, PrunedThrough: page.PrunedThrough}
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

// ReactOpToDomain maps a react op request to the domain op.
func ReactOpToDomain(in proto.ReactOpRequest) reaction.ReactOp {
	op := reaction.ReactOp{Kind: reaction.OpAdd, OpID: in.Op.OpID, Conv: in.Op.ConvID, Seq: in.Op.MessageSeq,
		ReactID: in.Op.ReactID, Delta: in.Op.Delta, Effect: in.Op.Effect}
	if op.Effect == "tap" {
		op.Effect = reaction.EffectTap
	}
	if in.Clear {
		op.Kind = reaction.OpClear
	}
	return op
}

// ReactReplyToContract maps a decision to REACT_ACK (APPLIED, NOOP) or REACT_REJECT. A refusal
// carries no reaction data.
func ReactReplyToContract(op reaction.ReactOp, d reaction.Decision) proto.ReactOpReply {
	switch d.Code {
	case reaction.Applied, reaction.Noop:
		return proto.ReactOpReply{Ack: &proto.ReactAckMsg{OpID: op.OpID, Outcome: string(d.Code), ConvID: op.Conv,
			MessageSeq: op.Seq, EventSeq: d.EventSeq, ReactKey: keyOf(d.ReactKey), Count: d.Count, Revision: d.Revision}}
	}
	return proto.ReactOpReply{Reject: &proto.ReactRejectMsg{OpID: op.OpID, Code: string(d.Code)}}
}

// EventToContract maps an observation event to its wire form.
func EventToContract(e reaction.Event) proto.EventMsg {
	return proto.EventMsg{ConvID: e.Conv, EventSeq: e.EventSeq, Kind: e.Kind, MessageSeq: e.MessageSeq,
		ActorUser: e.ActorUser, ActorDevice: e.ActorDevice, OpID: e.OpID, ReactKey: keyOf(e.ReactKey),
		Count: e.Count, Revision: e.Revision, IsNoop: e.Noop, Effect: e.Effect}
}

func keyOf(k string) *string {
	if k == "" {
		return nil
	}
	return &k
}
