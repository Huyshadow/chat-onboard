package chat

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	identitydom "github.com/huydang/backend/internal/domain/identity"
	"github.com/huydang/backend/internal/platform/httpx"
	"github.com/huydang/backend/internal/platform/observability/metrics"
)

// handleSendBatch implements SEND_BATCH → ACK_BATCH (v6, spec §6.1). Answers:
//   - 400 bad_request: a malformed batch (no items, more than proto.MaxBatchMsgs, items over
//     proto.MaxBatchBytes, a malformed item, a recall that is not alone). Final; nothing saved.
//   - 200 ACK_BATCH{status: retry}: nothing saved and resending the same batch is safe (a lookup
//     or the transaction failed, no owner core answered, this core was fenced).
//   - 200 ACK_BATCH with one item per message (ok / dup / rejected + code).
//
// Every answer is counted by result (metrics "sends"), one per batch.
func (rt *Handler) handleSendBatch(w http.ResponseWriter, r *http.Request) {
	result := "ok"
	start := time.Now()
	defer func() {
		metrics.Sends.Add(result, 1)
		metrics.SendLatency.Observe(time.Since(start))
	}()
	user, device, ok := identity(r)
	var in proto.SendBatchMsg
	if !ok || httpx.DecodeBody(r, &in) != nil || !validBatch(in) {
		result = proto.CodeBadRequest
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	res, err := rt.cfg.Send.Execute(r.Context(), appchat.SendBatchCommand{
		Caller:    identitydom.Caller{User: user, Device: device},
		ConvID:    in.ConvID,
		Items:     itemsToDomain(in.Items),
		Forwarded: r.Header.Get(HeaderForwarded) != "",
	})
	switch {
	case errors.Is(err, appchat.ErrBadRequest):
		result = proto.CodeBadRequest
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	case err != nil:
		if !errors.Is(err, appchat.ErrRetry) {
			slog.Error("send batch failed", "conv", in.ConvID, "err", err)
		}
		result = proto.CodeRetry
		writeJSON(w, http.StatusOK, proto.AckBatchMsg{ConvID: in.ConvID, Status: proto.BatchRetry})
		return
	}
	writeJSON(w, http.StatusOK, AckBatchToContract(res))
}

// validBatch checks a SEND_BATCH's shape before any lookup: 1..MaxBatchMsgs items, at most
// MaxBatchBytes of them (each item's JSON encoding), each one a valid SEND.
func validBatch(in proto.SendBatchMsg) bool {
	if in.ConvID <= 0 || len(in.Items) == 0 || len(in.Items) > proto.MaxBatchMsgs {
		return false
	}
	size := 0
	for _, it := range in.Items {
		b, err := json.Marshal(it)
		if err != nil {
			return false
		}
		if size += len(b); size > proto.MaxBatchBytes {
			return false
		}
		if !validSend(proto.SendMsg{ConvID: in.ConvID, ClientMsgID: it.ClientMsgID, Body: it.Body,
			Attachment: it.Attachment, Kind: it.Kind, RefSeq: it.RefSeq, Sealed: it.Sealed}) {
			return false
		}
	}
	return true
}

// itemsToDomain maps SEND_BATCH items to the domain's new messages (the conversation and the
// sender are the use case's to stamp).
func itemsToDomain(items []proto.SendItem) []chat.NewMessage {
	out := make([]chat.NewMessage, len(items))
	for i, it := range items {
		out[i] = chat.NewMessage{ClientMsgID: it.ClientMsgID, Body: it.Body, Attachment: attachmentToDomain(it.Attachment),
			Kind: it.Kind, RefSeq: it.RefSeq, Sealed: it.Sealed}
	}
	return out
}

// itemsToContract is itemsToDomain's inverse, for a forward to the owner core.
func itemsToContract(ms []chat.NewMessage) []proto.SendItem {
	out := make([]proto.SendItem, len(ms))
	for i, m := range ms {
		out[i] = proto.SendItem{ClientMsgID: m.ClientMsgID, Body: m.Body, Attachment: attachmentToContract(m.Attachment),
			Kind: m.Kind, RefSeq: m.RefSeq, Sealed: m.Sealed}
	}
	return out
}

// AckBatchToContract maps the use case's verdicts to the ACK_BATCH body.
func AckBatchToContract(res appchat.SendBatchResult) proto.AckBatchMsg {
	out := proto.AckBatchMsg{ConvID: res.ConvID, Items: make([]proto.AckItem, len(res.Items))}
	for i, it := range res.Items {
		out.Items[i] = proto.AckItem{ClientMsgID: it.ClientMsgID, Status: string(it.Status), Code: it.Code,
			ServerMsgID: it.ServerMsgID, ServerID: it.ServerID, TS: it.TS, EventSeq: it.EventSeq, Pts: it.Pts, PtsCount: it.PtsCount}
	}
	return out
}

// ackBatchToDomain is AckBatchToContract's inverse, for the owner core's answer to a forward.
func ackBatchToDomain(a proto.AckBatchMsg) appchat.SendBatchResult {
	out := appchat.SendBatchResult{ConvID: a.ConvID, Items: make([]appchat.AckItem, len(a.Items))}
	for i, it := range a.Items {
		out.Items[i] = appchat.AckItem{ClientMsgID: it.ClientMsgID, Status: chat.ItemStatus(it.Status), Code: it.Code,
			ServerMsgID: it.ServerMsgID, ServerID: it.ServerID, TS: it.TS, EventSeq: it.EventSeq, Pts: it.Pts, PtsCount: it.PtsCount}
	}
	return out
}

// rejectErr is the error a rejected item stands for on the one-message POST /send: the same
// error statusFor turns into that refusal's HTTP status and code.
func rejectErr(code string) error {
	switch code {
	case chat.RejectForbidden:
		return appchat.ErrForbidden
	case chat.RejectIDReused:
		return chat.ErrIDReused
	case chat.RejectNotAllowed:
		return chat.ErrNotAllowed
	case chat.RejectUserDisabled:
		return chat.ErrUserDisabled
	case chat.RejectDeviceRevoked:
		return chat.ErrDeviceRevoked
	case chat.RejectAttachmentUnusable:
		return appchat.ErrAttachmentUnusable
	}
	return errBadRequest
}
