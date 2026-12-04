package chat

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/platform/httpx"
	"github.com/huydang/backend/internal/platform/observability/trace"
)

// handleReactBatch implements REACT → REACT_ACK_BATCH (v11). Any core may take it: each message
// is decided under an advisory lock scoped to the user and message, with no partition owner. Answers:
//   - 400 bad_request: a malformed batch (no ops, a malformed op, an unknown op). Final; nothing decided.
//     The frame size and the maximum number of log rows per message bound the batch.
//   - 200 REACT_ACK_BATCH{status: RETRY}: a transaction failed. The messages decided before it are
//     committed and safe to resend (their ids dedupe), the batch is not answered as a whole.
//   - 200 REACT_ACK_BATCH{status: RATE_LIMITED, retry_after_ms}: the CS found the device over budget
//     (over_budget_ms) and some op is new. Nothing was written.
//   - 200 REACT_ACK_BATCH{status: OK}: one log seq per applied op and a code per rejected op.
//     A resend of an applied batch gets the first commit's seqs, also when over budget.
//
// Every batch that reaches the use case leaves one react.applied line (logReactApplied), keyed by the trace
// id withTrace restored from the CS's traceparent header, so it joins the CS's react.batch line.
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
	dbStart := time.Now()
	res, err := rt.cfg.Frames.ApplyBatch(r.Context(), actor, in.Conv, items, time.Duration(in.OverBudgetMs)*time.Millisecond)
	dbMs := time.Since(dbStart).Milliseconds()
	switch {
	case errors.Is(err, appreaction.ErrBadRequest):
		logReactApplied(r.Context(), in, appreaction.BatchResult{Status: proto.CodeBadRequest}, dbMs)
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	case err != nil:
		slog.Error("react batch failed", "conv", in.Conv, "err", err)
		logReactApplied(r.Context(), in, appreaction.BatchResult{Status: appreaction.StatusRetry}, dbMs)
		writeJSON(w, http.StatusOK, proto.ReactAckBatchMsg{Conv: in.Conv, IDs: reactIDs(in.Ops), Status: proto.ReactStatusRetry})
		return
	}
	logReactApplied(r.Context(), in, res, dbMs)
	writeJSON(w, http.StatusOK, ReactAckBatchToContract(in.Conv, in.Ops, res))
}

// logReactApplied writes the react.applied summary line of one batch (keys fixed: Loki queries and the
// observation collector parse them): the batch size, status, the highest changed seq per message
// as msg:seq (also carried in SIGNAL), rejection and signal counts, and commit and processing times.
// `replayed` lists the ops answered from an earlier commit (client_react_ids, cut at 20 then +N).
// A batch that was not OK is info, an OK one is debug (CHAT_LOG=debug). No user, emoji, or text.
//
// Two keys say what each op did (reaction observability catalogue): `effect` is client_react_id:outcome
// per op in batch order (applied, noop for a clear with nothing to remove, replayed, rejected: the
// outcome of the op, not the long-press animation the SIGNAL carries), cut at 20 then +N, and
// `rejected_codes` counts the refusals by code (id_reused:2,unknown_react:1, sorted by code). A reader
// can then tell a doubled reaction from a replayed one without the database.
func logReactApplied(ctx context.Context, in proto.ReactBatchMsg, res appreaction.BatchResult, dbMs int64) {
	level := slog.LevelDebug
	if res.Status != appreaction.StatusOK {
		level = slog.LevelInfo
	}
	// Each msg:seq pair matches the corresponding SIGNAL item.
	msgs := make([]string, len(res.Signals))
	for i, sig := range res.Signals {
		msgs[i] = fmt.Sprintf("%d:%d", sig.Msg, sig.Seq)
	}
	replayed := res.Replayed
	more := 0
	if len(replayed) > 20 {
		replayed, more = replayed[:20], len(replayed)-20
	}
	replayedField := strings.Join(replayed, ",")
	if more > 0 {
		replayedField += fmt.Sprintf(",+%d", more)
	}
	effects := make([]string, 0, len(res.Ops))
	for _, o := range res.Ops {
		effects = append(effects, o.ClientReactID+":"+o.Outcome)
	}
	if len(effects) > 20 {
		effects = append(effects[:20:20], fmt.Sprintf("+%d", len(res.Ops)-20))
	}
	codes := map[string]int{}
	for _, r := range res.Rejected {
		codes[r.Code]++
	}
	codeList := make([]string, 0, len(codes))
	for c := range codes {
		codeList = append(codeList, c)
	}
	slices.Sort(codeList)
	for i, c := range codeList {
		codeList[i] = fmt.Sprintf("%s:%d", c, codes[c])
	}
	slog.Log(ctx, level, "react.applied", "trace_id", trace.ID(trace.From(ctx)), "conv", in.Conv,
		"batch_n", len(in.Ops), "status", res.Status, "msgs", strings.Join(msgs, ","), "rejected", len(res.Rejected),
		"signals_enqueued", len(res.Signals), "server_ts", res.ServerTs, "db_ms", dbMs, "replayed", replayedField,
		"effect", strings.Join(effects, ","), "rejected_codes", strings.Join(codeList, ","))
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
			out[i].Amount = op.Amount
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

// ReactAckBatchToContract maps a batch's result to its REACT_ACK_BATCH: ids in op order,
// committed seqs for the applied ops (including replays), and codes for the rejected ones.
func ReactAckBatchToContract(conv int64, ops []proto.ReactOp, res appreaction.BatchResult) proto.ReactAckBatchMsg {
	out := proto.ReactAckBatchMsg{Conv: conv, IDs: reactIDs(ops), Status: res.Status, ServerTs: res.ServerTs}
	if res.Status == appreaction.StatusRateLimited {
		out.RetryAfterMs = max(1, res.RetryAfter.Milliseconds())
		return out
	}
	for _, op := range res.Ops {
		if op.Status == reaction.StatusOK {
			out.Seqs = append(out.Seqs, proto.ReactOpSeq{ClientReactID: op.ClientReactID, Seq: op.Seq})
		}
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
