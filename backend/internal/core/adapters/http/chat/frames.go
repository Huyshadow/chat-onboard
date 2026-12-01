package chat

import (
	"errors"
	"log/slog"
	"net/http"

	"github.com/huydang/backend/internal/contract/proto"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/platform/httpx"
)

// handleReactBatch implements REACT → REACT_ACK_BATCH (v8, spec §6.5). Any core may take it: the
// batch is decided under the messages' row locks, so it needs no partition owner. Answers:
//   - 400 bad_request: a malformed batch (no items, more than proto.ReactBatchMax, a malformed
//     item, an unknown op). Final; nothing decided.
//   - 200 REACT_ACK_BATCH{status: retry}: the transaction failed, nothing was saved and resending
//     the same batch is safe.
//   - 200 REACT_ACK_BATCH with one item per tap (ok with rev and the actor's pts, or rejected with
//     a code). A resend of an ok tap returns its ORIGINAL rev and pts.
func (rt *Handler) handleReactBatch(w http.ResponseWriter, r *http.Request) {
	user, device, ok := identity(r)
	var in proto.ReactBatchMsg
	if !ok || httpx.DecodeBody(r, &in) != nil || in.ConvID <= 0 {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	items, ok := reactItemsToDomain(in.Items)
	if !ok {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	actor := reaction.Actor{User: user, Device: device}
	res, err := rt.cfg.Frames.ApplyBatch(r.Context(), actor, in.ConvID, items)
	switch {
	case errors.Is(err, appreaction.ErrBadRequest):
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	case err != nil:
		slog.Error("react batch failed", "conv", in.ConvID, "err", err)
		writeJSON(w, http.StatusOK, proto.ReactAckBatchMsg{ConvID: in.ConvID, Status: proto.BatchRetry})
		return
	}
	writeJSON(w, http.StatusOK, ReactAckBatchToContract(in.ConvID, user, res))
}

// handleReactRead implements REACT_READ → READ_ACK's `react` payload (v9, spec §6.5, Ruling R6): one
// `react_read` update per item in the caller's own log. Answers:
//   - 400 bad_request: no items, more than proto.ReactReadMax, or a conv_id / server_id / rev at or
//     below 0. Final; nothing written.
//   - 503 retry: the transaction failed, nothing was written; resending is safe (a cursor).
//   - 200 ReactReadAck with one item per request item: its pts in my log, or 0 / 0 when it was
//     dropped (not a member of the chat, or no such message).
func (rt *Handler) handleReactRead(w http.ResponseWriter, r *http.Request) {
	user, device, ok := identity(r)
	var in proto.ReactReadMsg
	if !ok || httpx.DecodeBody(r, &in) != nil {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	items := make([]reaction.ReadItem, len(in.Items))
	for i, it := range in.Items {
		items[i] = reaction.ReadItem{ConvID: it.ConvID, ServerID: it.ServerID, Rev: it.Rev}
	}
	res, err := rt.cfg.Frames.ReactRead(r.Context(), reaction.Actor{User: user, Device: device}, items)
	switch {
	case errors.Is(err, appreaction.ErrBadRequest):
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	case err != nil:
		slog.Error("react read failed", "err", err)
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
		return
	}
	out := proto.ReactReadAck{Items: make([]proto.ReactReadAckItem, len(res))}
	for i, x := range res {
		out.Items[i] = proto.ReactReadAckItem{ConvID: x.Item.ConvID, ServerID: x.Item.ServerID, Pts: x.Pts.Pts, PtsCount: x.Pts.PtsCount}
	}
	writeJSON(w, http.StatusOK, out)
}

// reactItemsToDomain maps the wire items to domain items; false when an op is neither add nor clear.
func reactItemsToDomain(in []proto.ReactItem) ([]reaction.Item, bool) {
	out := make([]reaction.Item, len(in))
	for i, it := range in {
		out[i] = reaction.Item{ClientReactID: it.ClientReactID, ServerID: it.ServerID, ReactKey: it.ReactKey, Effect: it.Effect}
		switch it.Op {
		case "add":
			out[i].Op = reaction.OpAdd
		case "clear":
			out[i].Op = reaction.OpClear
		default:
			return nil, false
		}
	}
	return out, true
}

// ReactAckBatchToContract maps a batch's results to its REACT_ACK_BATCH: each ok item carries its
// rev and the ACTOR's pts for it (a hint: the update itself reaches the device by push or
// getDifference), each rejected item its code.
func ReactAckBatchToContract(conv int64, actor string, res []reaction.ItemResult) proto.ReactAckBatchMsg {
	out := proto.ReactAckBatchMsg{ConvID: conv, Items: make([]proto.ReactAckItem, len(res))}
	for i, r := range res {
		it := proto.ReactAckItem{ClientReactID: r.ClientReactID, Status: proto.AckOK}
		if r.Status == reaction.StatusRejected {
			it.Status, it.Code = proto.AckRejected, r.Code
		} else {
			p := r.Pts[actor]
			it.Rev, it.Pts, it.PtsCount = r.Rev, p.Pts, p.PtsCount
		}
		out.Items[i] = it
	}
	return out
}

// ReactUpdateToContract maps a react update's payload to its wire form. Rows is never nil: an
// emptied set travels as [].
func ReactUpdateToContract(u chat.ReactUpdate) *proto.ReactUpdate {
	out := &proto.ReactUpdate{ServerID: u.ServerID, Rev: u.Rev, Rows: reactionsToContract(u.Rows)}
	if out.Rows == nil {
		out.Rows = []proto.MessageReactMsg{}
	}
	if u.Op != nil {
		out.Op = &proto.ReactOpInfo{User: u.Op.User, Device: u.Op.Device, ClientReactID: u.Op.ClientReactID,
			ReactKey: u.Op.ReactKey, Op: u.Op.Op, Effect: u.Op.Effect, Rev: u.Op.Rev}
	}
	return out
}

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
