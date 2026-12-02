package chat

import (
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/platform/httpx"
)

// handleReactBatch implements REACT → REACT_ACK_BATCH (v10, spec §3). Any core may take it: each message
// is decided under its row lock, so it needs no partition owner. Answers:
//   - 400 bad_request: a malformed batch (no ops, a malformed op, an unknown op). Final; nothing decided.
//     There is no cap on the number of ops.
//   - 200 REACT_ACK_BATCH{status: RETRY}: a transaction failed. The messages decided before it are
//     committed and safe to resend (their ids dedupe), the batch is not answered as a whole.
//   - 200 REACT_ACK_BATCH{status: RATE_LIMITED, retry_after_ms}: the CS found the device over budget
//     (over_budget_ms) and some op is new. Nothing was written.
//   - 200 REACT_ACK_BATCH{status: OK}: one state per message (rev, counts, mine) and the rejected ops.
//     A resend of an applied batch gets the messages' current state, also when over budget.
func (rt *Handler) handleReactBatch(w http.ResponseWriter, r *http.Request) {
	user, device, ok := identity(r)
	var in proto.ReactBatchMsg
	if !ok || httpx.DecodeBody(r, &in) != nil || in.Conv <= 0 || in.OverBudgetMs < 0 {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	items, ok := reactOpsToDomain(in.Ops)
	if !ok {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	actor := reaction.Actor{User: user, Device: device}
	res, err := rt.cfg.Frames.ApplyBatch(r.Context(), actor, in.Conv, items, time.Duration(in.OverBudgetMs)*time.Millisecond)
	switch {
	case errors.Is(err, appreaction.ErrBadRequest):
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	case err != nil:
		slog.Error("react batch failed", "conv", in.Conv, "err", err)
		writeJSON(w, http.StatusOK, proto.ReactAckBatchMsg{Conv: in.Conv, IDs: reactIDs(in.Ops), Status: proto.ReactStatusRetry})
		return
	}
	writeJSON(w, http.StatusOK, ReactAckBatchToContract(in.Conv, in.Ops, res))
}

// reactOpsToDomain maps the wire ops to domain items; false when an op is neither add nor clear.
// The wire's emoji is the react_key.
func reactOpsToDomain(in []proto.ReactOp) ([]reaction.Item, bool) {
	out := make([]reaction.Item, len(in))
	for i, op := range in {
		out[i] = reaction.Item{ClientReactID: op.ClientReactID, ServerID: op.Msg, ReactKey: op.Emoji, Effect: op.Effect}
		switch op.Op {
		case proto.ReactOpAdd:
			out[i].Op = reaction.OpAdd
		case proto.ReactOpClear:
			out[i].Op = reaction.OpClear
		default:
			return nil, false
		}
	}
	return out, true
}

func reactIDs(ops []proto.ReactOp) []string {
	ids := make([]string, len(ops))
	for i, op := range ops {
		ids[i] = op.ClientReactID
	}
	return ids
}

// ReactAckBatchToContract maps a batch's result to its REACT_ACK_BATCH: ids in op order, one state per
// message, the rejected ops. Counts and mine are never null.
func ReactAckBatchToContract(conv int64, ops []proto.ReactOp, res appreaction.BatchResult) proto.ReactAckBatchMsg {
	out := proto.ReactAckBatchMsg{Conv: conv, IDs: reactIDs(ops), Status: res.Status, ServerTs: res.ServerTs}
	if res.Status == appreaction.StatusRateLimited {
		out.RetryAfterMs = max(1, res.RetryAfter.Milliseconds())
		return out
	}
	for _, m := range res.Msgs {
		st := proto.ReactMsgState{Msg: m.Msg, Rev: m.Rev, Counts: m.Counts, Mine: m.Mine, MineCounts: m.MineCounts}
		if st.Counts == nil {
			st.Counts = map[string]int{}
		}
		if st.Mine == nil {
			st.Mine = []string{}
		}
		if st.MineCounts == nil {
			st.MineCounts = map[string]int{}
		}
		out.Msgs = append(out.Msgs, st)
	}
	for _, r := range res.Rejected {
		out.Rejected = append(out.Rejected, proto.ReactRejected{ClientReactID: r.ClientReactID, Code: r.Code})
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
