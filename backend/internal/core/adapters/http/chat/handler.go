// Package chat is the core's HTTP face (artifact §2 node "Message Router", edges ④ ⑤ ⑭): the
// adapter that turns the CS's requests into calls on the use cases in core/application/chat. The
// CS calls it for every request a client makes; it never holds a socket.
//
// v2 (diagram "Send/sync/receipts v2"): SEND_BATCH mints a Snowflake server_id on whichever core
// gets it and saves the messages with their fan-out tasks; the fan-out worker fills every target
// device's queue after the commit. A device reads its own queue (PULL, VERIFY) and a chat's
// history (SYNC_BATCH). No core owns a conversation, so there is no routing and no forwarding.
//
// The Handler is stateless (all state is in Postgres and Redis behind the use cases), so any core
// can receive any request: the CS just round-robins.
package chat

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	identitydom "github.com/huydang/backend/internal/domain/identity"
	"github.com/huydang/backend/internal/domain/queue"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/httpx"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/platform/observability/trace"
)

// Headers the CS sets after it authenticated the socket (defined in proto since ZL-M6). The core
// trusts them because only the CS can reach the core: every port binds loopback (ZL-M6), and in
// real life a private network plus mTLS. A client talks HTTP to the core only for /media.
const (
	HeaderUser   = proto.HeaderUser
	HeaderDevice = proto.HeaderDevice
)

// Config holds what the Handler serves. Each use case arrives built, with its ports wired.
type Config struct {
	Send     *appchat.SendService
	Sync     *appchat.SyncService
	Inbox    *appchat.InboxService
	Receipts *appchat.ReceiptService

	// Background is the scheduler the receipt jobs run in; the Handler only waits for it at
	// shutdown (Handler.Wait).
	Background interface{ Wait() }

	// AuthSecret (ZL-M7 A9) makes the core refuse any call whose identity headers the CS (or a
	// forwarding core) did not sign with it. nil keeps the trusting demo: anyone who reaches the
	// port can claim any user.
	AuthSecret []byte
}

// Handler serves the core HTTP API.
type Handler struct{ cfg Config }

// New builds a Handler.
func New(cfg Config) *Handler { return &Handler{cfg: cfg} }

// Handler exposes the endpoints. All but PULL are POST with a JSON body, mirroring the frame
// types one to one, so CS code is a thin translator. PULL is a plain GET (the client reads its
// queue over HTTP through the CS).
func (rt *Handler) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /send_batch", rt.handleSendBatch)
	mux.HandleFunc("GET /pull", rt.handlePull)
	mux.HandleFunc("POST /verify", rt.handleVerify)
	mux.HandleFunc("POST /sync_batch", rt.handleSyncBatch)
	mux.HandleFunc("POST /register_device", rt.handleRegister)
	mux.HandleFunc("POST /read", rt.handleRead)
	mux.HandleFunc("POST /delivered", rt.handleDelivered)
	mux.HandleFunc("POST /delivered_batch", rt.handleDeliveredBatch)
	mux.HandleFunc("POST /inbox", rt.handleInbox)
	if rt.cfg.AuthSecret == nil {
		return withTrace(mux)
	}
	return withTrace(rt.requireSigned(mux))
}

// withTrace puts the caller's traceparent (or a new one) in the request context (ZL-M7 A19).
func withTrace(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(w, r.WithContext(trace.With(r.Context(), trace.Child(r.Header.Get(trace.Header)))))
	})
}

// requireSigned wraps the chat API (ZL-M7 A9): a call whose identity headers lack a valid,
// fresh CS signature is refused before any handler reads them. The answer is 401 with the
// existing code "forbidden" (no new code may reach a v1 socket through the CS).
func (rt *Handler) requireSigned(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := auth.VerifyRequest(rt.cfg.AuthSecret, r, time.Now()); err != nil {
			slog.Warn("refused unsigned core call", "path", r.URL.Path, "err", err)
			writeErr(w, http.StatusUnauthorized, proto.CodeForbidden, "")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// Wait blocks until background fan-outs finish, so a graceful shutdown doesn't cut a
// delivery halfway (it would be recovered by SYNC anyway, but clean is nicer). After Wait no new
// background job starts: a handler that outlived the HTTP drain timeout can no longer call
// bg.Add while bg.Wait runs, which sync.WaitGroup forbids (ZL-M6, audit shutdown (b)).
func (rt *Handler) Wait() { rt.cfg.Background.Wait() }

// identity reads the authenticated user/device the CS attached. Missing headers mean a
// caller other than our CS, so refuse.
func identity(r *http.Request) (identitydom.Caller, bool) {
	user, device := r.Header.Get(HeaderUser), r.Header.Get(HeaderDevice)
	return identitydom.Caller{User: user, Device: device}, user != "" && device != ""
}

// handleSendBatch implements SEND_BATCH → ACK_BATCH. A whole-batch error is an ERROR answer
// (bad_request, forbidden: final; retry: resend the same batch); otherwise every message has its
// own result. Every message is counted by result (metrics "sends").
func (rt *Handler) handleSendBatch(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	defer func() { metrics.SendLatency.Observe(time.Since(start)) }()
	caller, ok := identity(r)
	var in proto.SendBatchMsg
	if !ok || httpx.DecodeBody(r, &in) != nil || in.ConvID <= 0 {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	msgs := make([]chat.NewMessage, len(in.Msgs))
	for i, m := range in.Msgs {
		msgs[i] = OutgoingToDomain(in.ConvID, m)
	}
	out, err := rt.cfg.Send.ExecuteBatch(r.Context(), caller, in.ConvID, msgs)
	if err != nil {
		status, e := statusFor(err)
		if status == http.StatusInternalServerError {
			slog.Error("send failed", "conv", in.ConvID, "err", err)
		}
		metrics.Sends.Add(e.Code, int64(len(in.Msgs)))
		httpx.WriteErr(w, status, e)
		return
	}
	ack := proto.AckBatchMsg{ConvID: in.ConvID, Results: make([]proto.AckResult, len(out))}
	for i, o := range out {
		ack.Results[i] = proto.AckResult{ClientMsgID: o.ClientMsgID, Status: o.Status, ServerID: o.ServerID, TS: o.TS, Code: o.Code}
		metrics.Sends.Add(sendResult(o.Status), 1)
	}
	writeJSON(w, http.StatusOK, ack)
}

// sendResult names one message's result for the "sends" counter: the RED metrics' rate and errors.
func sendResult(status string) string {
	switch status {
	case appchat.StatusOK, appchat.StatusDup:
		return "ok"
	case appchat.StatusRejected:
		return "rejected"
	}
	return proto.CodeRetry
}

// handlePull returns one page of the caller's queue after from_action_id (PULL). A device asking
// from below its evicted point gets 410 "evicted" and refills from history.
func (rt *Handler) handlePull(w http.ResponseWriter, r *http.Request) {
	caller, ok := identity(r)
	from, ferr := strconv.ParseInt(r.URL.Query().Get("from_action_id"), 10, 64)
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if !ok || ferr != nil {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	page, err := rt.cfg.Sync.Pull(r.Context(), caller, from, limit)
	if err != nil {
		status, e := statusFor(err)
		httpx.WriteErr(w, status, e)
		return
	}
	writeJSON(w, http.StatusOK, proto.PullResultMsg{Entries: EntriesToContract(page.Entries), HasMore: page.HasMore,
		LastActionID: page.LastActionID})
}

// handleVerify answers VERIFY with PUSH_MISS: the caller's entries in the ranges it is missing.
func (rt *Handler) handleVerify(w http.ResponseWriter, r *http.Request) {
	caller, ok := identity(r)
	var in proto.VerifyMsg
	if !ok || httpx.DecodeBody(r, &in) != nil {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	rs := make([]queue.Range, len(in.Ranges))
	for i, x := range in.Ranges {
		rs[i] = queue.Range{From: x[0], To: x[1]}
	}
	es, err := rt.cfg.Sync.Verify(r.Context(), caller, rs)
	if err != nil {
		status, e := statusFor(err)
		httpx.WriteErr(w, status, e)
		return
	}
	writeJSON(w, http.StatusOK, proto.PushMissMsg{Entries: EntriesToContract(es)})
}

// handleSyncBatch returns one page of a chat's history below before_server_id (SYNC_BATCH),
// newest first, cut to fit a frame, with the other members' receipts.
func (rt *Handler) handleSyncBatch(w http.ResponseWriter, r *http.Request) {
	caller, ok := identity(r)
	var in proto.SyncBatchMsg
	if !ok || httpx.DecodeBody(r, &in) != nil || in.ConvID <= 0 || in.BeforeServerID < 0 {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	limit := in.Limit
	if limit <= 0 || limit > proto.SyncPageSize {
		limit = proto.SyncPageSize
	}
	page, more, err := rt.cfg.Sync.History(r.Context(), caller, in.ConvID, in.BeforeServerID, limit)
	if err != nil {
		status, e := statusFor(err)
		httpx.WriteErr(w, status, e)
		return
	}
	rows := make([]proto.Message, len(page))
	for i, m := range page {
		rows[i] = MessageToContract(m)
	}
	msgs, cut := pageByBytes(rows, proto.SyncPageBytes)
	if cut {
		metrics.SyncPagesCut.Add(1)
	}
	res := proto.SyncBatchResultMsg{ConvID: in.ConvID, Messages: msgs, HasMore: more || cut}
	// Best-effort: a Redis error costs the snapshot, not the messages; an oversized one is dropped.
	if rcpts, err := rt.cfg.Sync.Receipts(r.Context(), caller, in.ConvID); err == nil {
		res.Receipts = ReceiptsToContract(rcpts)
	}
	if b, err := json.Marshal(res); err != nil || len(b)+1 > proto.MaxFrame {
		res.Receipts = nil
	}
	writeJSON(w, http.StatusOK, res)
}

// pageByBytes keeps the longest prefix of msgs whose JSON encoding fits in budget bytes, and
// reports whether it had to cut (ZL-M6, audit S1): a page that encodes past MaxFrame could never
// be written to the socket. The first message is always kept, even alone over budget, so a page
// always makes progress.
func pageByBytes(msgs []proto.Message, budget int) ([]proto.Message, bool) {
	used := 0
	for i, m := range msgs {
		b, err := json.Marshal(m)
		if err != nil {
			return msgs[:i], true
		}
		used += len(b) + 1 // +1 for the comma between array elements
		if used > budget && i > 0 {
			return msgs[:i], true
		}
		if used > budget {
			return msgs[:1], len(msgs) > 1
		}
	}
	return msgs, false
}

// handleRegister registers the calling device at HELLO and returns its newest action_id.
func (rt *Handler) handleRegister(w http.ResponseWriter, r *http.Request) {
	caller, ok := identity(r)
	if !ok {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	head, err := rt.cfg.Sync.Register(r.Context(), caller)
	if err != nil {
		status, e := statusFor(err)
		httpx.WriteErr(w, status, e)
		return
	}
	writeJSON(w, http.StatusOK, proto.RegisterDeviceResult{LastActionID: head})
}

// cursorRequest decodes a READ or DELIVERED body and identifies the caller. ok=false means an
// error was already written. Authorization and the clamp of up_to_id to the newest real
// server_id are the receipt service's.
func (rt *Handler) cursorRequest(w http.ResponseWriter, r *http.Request) (caller identitydom.Caller, in proto.ReadMsg, ok bool) {
	caller, ok = identity(r)
	if !ok || httpx.DecodeBody(r, &in) != nil || in.ConvID <= 0 || in.UpToID < 0 {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return caller, in, false
	}
	return caller, in, true
}

// cursorAnswer writes the answer to a READ or DELIVERED: 204 once the cursors are stored, 403 for
// a non-member, 503 retry for anything else.
func cursorAnswer(w http.ResponseWriter, err error) {
	switch {
	case err == nil:
		w.WriteHeader(http.StatusNoContent)
	case errors.Is(err, appchat.ErrForbidden):
		writeErr(w, http.StatusForbidden, proto.CodeForbidden, "")
	default:
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
	}
}

// handleRead moves the user's read cursor (READ).
func (rt *Handler) handleRead(w http.ResponseWriter, r *http.Request) {
	caller, in, ok := rt.cursorRequest(w, r)
	if !ok {
		return
	}
	cursorAnswer(w, rt.cfg.Receipts.Read(r.Context(), caller, in.ConvID, in.UpToID))
}

// handleDelivered moves the user's delivered cursor (DELIVERED, ZL-M4).
func (rt *Handler) handleDelivered(w http.ResponseWriter, r *http.Request) {
	caller, in, ok := rt.cursorRequest(w, r)
	if !ok {
		return
	}
	cursorAnswer(w, rt.cfg.Receipts.Delivered(r.Context(), caller, in.ConvID, in.UpToID))
}

// handleDeliveredBatch moves the delivered cursor of every chat a PULL just brought up to date
// (DELIVERED_BATCH: one call for all chats). A chat the caller is not in is skipped, not an error:
// the others still count.
func (rt *Handler) handleDeliveredBatch(w http.ResponseWriter, r *http.Request) {
	caller, ok := identity(r)
	var in proto.DeliveredBatchMsg
	if !ok || httpx.DecodeBody(r, &in) != nil || len(in.Items) > 1000 {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	for _, it := range in.Items {
		if it.ConvID <= 0 || it.UpToID < 0 {
			writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
			return
		}
	}
	for _, it := range in.Items {
		err := rt.cfg.Receipts.Delivered(r.Context(), caller, it.ConvID, it.UpToID)
		if err != nil && !errors.Is(err, appchat.ErrForbidden) {
			writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
			return
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleInbox returns the sidebar (SYNC_CONVERSATIONS): conversations, newest server_id, unread.
// The first thing a cold-starting desktop asks for (artifact §5 "Cold start").
func (rt *Handler) handleInbox(w http.ResponseWriter, r *http.Request) {
	caller, ok := identity(r)
	if !ok {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	items, err := rt.cfg.Inbox.List(r.Context(), caller)
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
		return
	}
	writeJSON(w, http.StatusOK, proto.InboxResultMsg{Items: InboxItemsToContract(items)})
}

// writeJSON and writeErr are the httpx writers under the names every handler here uses.
func writeJSON(w http.ResponseWriter, status int, v any) { httpx.WriteJSON(w, status, v) }

// writeErr: see writeJSON. ref is the client_msg_id a failure is about, "" otherwise.
func writeErr(w http.ResponseWriter, status int, code, ref string) {
	httpx.WriteErr(w, status, proto.ErrorMsg{Code: code, Ref: ref})
}
