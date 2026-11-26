// Package chat is the core's HTTP face (artifact §2 node "Message Router", edges ④ ⑤ ⑭): the
// adapter that turns the CS's requests into calls on the use cases in core/application/chat. The
// CS calls it for every request a client makes; it never holds a socket.
//
// For SEND the use case does three things, in this order:
//
//  1. authorize: is the sender a member of the conversation?
//  2. route: who owns this conversation's partition? If it's me, sequence locally. If it's
//     another core, forward the request there. If nobody, try to take the partition.
//  3. after the commit, answer the CS with an ACK and start fan-out in the background.
//
// The Handler is stateless (all state is in Postgres, Redis, or the Sequencer behind the use
// cases), so any core can receive any request: the CS just round-robins.
package chat

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/chat"
	identitydom "github.com/huydang/backend/internal/domain/identity"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/httpx"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/platform/observability/trace"
)

// Headers the CS sets after it authenticated the socket (defined in proto since ZL-M6). The core
// trusts them because only the CS can reach the core: every port binds loopback (ZL-M6), and in
// real life a private network plus mTLS. A client talks HTTP to the core only for /media.
const (
	HeaderUser      = proto.HeaderUser
	HeaderDevice    = proto.HeaderDevice
	HeaderForwarded = proto.HeaderForwarded
)

// maxBody caps a message body. Not about storage: it bounds how much one SEND costs every
// recipient's socket.
const maxBody = 4000

// maxSealed caps an E2EE message's ciphertext (ZL-M7): a padded 4000-byte body plus the sender
// key header, signature and AEAD tag fits with room to spare.
const maxSealed = 8 << 10

// maxFileName caps an attachment's display name. It is shown to every receiver and ends up in
// a Content-Disposition header, so it must stay short.
const maxFileName = 255

// maxClientID caps client_msg_id and inc (ZL-M6, audit S5). Both are indexed: a value past
// Postgres' btree row limit, or one holding NUL, used to fail inside the INSERT and come back as
// 500 "retry", so the client resent a message that could never commit. A UUID is 36 bytes;
// DeskFlow caps its ids at 64 too.
const maxClientID = 64

// validID accepts a client_msg_id or inc of at most maxClientID bytes with no NUL.
func validID(s string) bool {
	return len(s) <= maxClientID && !strings.ContainsRune(s, 0)
}

// ValidFileName accepts a display name of at most maxFileName bytes with no NUL. Postgres can't
// store U+0000 in text or jsonb, and that failure used to surface as a 500 "retry", so the
// client resent the message forever (review 3, #2). Empty is allowed: it means "use the
// upload's own name".
func ValidFileName(s string) bool {
	return chat.ValidFileName(s)
}

// Config holds what the Handler serves. Each use case arrives built, with its ports wired.
type Config struct {
	Send     *appchat.SendService
	Sync     *appchat.SyncService
	Inbox    *appchat.InboxService
	Receipts *appchat.ReceiptService
	// Frames (RF-1) serves frame ops, event catch-up and the react catalogue. nil: /frames, /events
	// and /reacts are not routed.
	Frames *appreaction.Service

	// Background is the scheduler the use cases run their delivery in; the Handler only waits for
	// it at shutdown (Handler.Wait).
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

// Handler exposes the four endpoints. All are POST with a JSON body, mirroring the frame
// types one to one, so CS code is a thin translator.
func (rt *Handler) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /send", rt.handleSend)
	mux.HandleFunc("POST /read", rt.handleRead)
	mux.HandleFunc("POST /delivered", rt.handleDelivered)
	mux.HandleFunc("POST /sync", rt.handleSync)
	mux.HandleFunc("POST /inbox", rt.handleInbox)
	if rt.cfg.Frames != nil {
		mux.HandleFunc("POST /frames", rt.handleFrameOp)
		mux.HandleFunc("POST /events", rt.handleEvents)
		mux.HandleFunc("POST /reacts", rt.handleReacts)
	}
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
func identity(r *http.Request) (user, device string, ok bool) {
	user, device = r.Header.Get(HeaderUser), r.Header.Get(HeaderDevice)
	return user, device, user != "" && device != ""
}

// validSend reports whether a SEND is well-formed before any lookup. A recall carries only its
// target: text or a file on a recall would be content that nothing could ever recall.
func validSend(in proto.SendMsg) bool {
	if in.ConvID <= 0 || in.ClientMsgID == "" || !validID(in.ClientMsgID) || !validID(in.Inc) ||
		len(in.Body) > maxBody || strings.ContainsRune(in.Body, 0) {
		return false
	}
	switch in.Kind {
	case "":
		return in.RefSeq == 0 && (in.Body != "" || in.Attachment != nil || len(in.Sealed) > 0) &&
			(in.Body == "" || len(in.Sealed) == 0) && len(in.Sealed) <= maxSealed &&
			(in.Attachment == nil || ValidFileName(in.Attachment.Name))
	case proto.KindRecall:
		return in.RefSeq > 0 && in.Body == "" && in.Attachment == nil && len(in.Sealed) == 0
	}
	return false
}

// handleSend implements SEND → ACK. Every answer is counted by result (metrics "sends").
func (rt *Handler) handleSend(w http.ResponseWriter, r *http.Request) {
	rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
	start := time.Now()
	defer func() {
		metrics.Sends.Add(sendResult(rec.status), 1)
		metrics.SendLatency.Observe(time.Since(start))
	}()
	w = rec
	user, device, ok := identity(r)
	var in proto.SendMsg
	if !ok || httpx.DecodeBody(r, &in) != nil || !validSend(in) {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, in.ClientMsgID)
		return
	}
	res, err := rt.cfg.Send.Execute(r.Context(), appchat.SendCommand{
		Caller:    identitydom.Caller{User: user, Device: device},
		Message:   SendToDomain(in),
		Forwarded: r.Header.Get(HeaderForwarded) != "",
	})
	if err != nil {
		status, e := statusFor(err, in.ClientMsgID)
		if status == http.StatusInternalServerError {
			slog.Error("send failed", "conv", in.ConvID, "err", err)
		}
		httpx.WriteErr(w, status, e)
		return
	}
	ack := proto.AckMsg{ClientMsgID: res.ClientMsgID, ServerMsgID: res.ServerMsgID,
		ConvID: res.ConvID, ServerID: res.Seq, TS: res.TS, EventSeq: res.EventSeq}
	writeJSON(w, http.StatusOK, ack)
}

// statusRecorder remembers the status a handler wrote, so handleSend can count its result in one
// place instead of at each of its ten exits.
type statusRecorder struct {
	http.ResponseWriter
	status int
}

// WriteHeader records the status and passes it on.
func (s *statusRecorder) WriteHeader(code int) {
	s.status = code
	s.ResponseWriter.WriteHeader(code)
}

// sendResult names a SEND answer for the "sends" counter: the RED metrics' rate and errors.
func sendResult(status int) string {
	switch status {
	case http.StatusOK:
		return "ok"
	case http.StatusBadRequest:
		return proto.CodeBadRequest
	case http.StatusForbidden:
		return proto.CodeForbidden
	case http.StatusConflict:
		return "conflict" // out_of_order or not_allowed: the client's state, not a server fault
	}
	return proto.CodeRetry
}

// cursorRequest decodes a READ or DELIVERED body and identifies the caller. ok=false means an
// error was already written. Authorization and the clamp of up_to_seq to the last real seq are
// the receipt service's.
func (rt *Handler) cursorRequest(w http.ResponseWriter, r *http.Request) (caller identitydom.Caller, in proto.ReadMsg, ok bool) {
	user, device, ok := identity(r)
	if !ok || httpx.DecodeBody(r, &in) != nil || in.ConvID <= 0 || in.UpToSeq < 0 {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return caller, in, false
	}
	return identitydom.Caller{User: user, Device: device}, in, true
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
	cursorAnswer(w, rt.cfg.Receipts.Read(r.Context(), caller, in.ConvID, in.UpToSeq))
}

// handleDelivered moves the user's delivered cursor (DELIVERED, ZL-M4).
func (rt *Handler) handleDelivered(w http.ResponseWriter, r *http.Request) {
	caller, in, ok := rt.cursorRequest(w, r)
	if !ok {
		return
	}
	cursorAnswer(w, rt.cfg.Receipts.Delivered(r.Context(), caller, in.ConvID, in.UpToSeq))
}

// handleSync returns one page of messages after from_seq (SYNC_MESSAGES, edge ⑭). Reads go
// straight to the Log; no owner is needed. A recall rewrites an old row, but a reader sees it either
// before or after the recall's transaction, both valid states, so any core may serve SYNC.
func (rt *Handler) handleSync(w http.ResponseWriter, r *http.Request) {
	user, device, ok := identity(r)
	var in proto.SyncMsg
	if !ok || httpx.DecodeBody(r, &in) != nil || in.ConvID <= 0 || in.FromSeq < 0 {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	caller := identitydom.Caller{User: user, Device: device}
	page, err := rt.cfg.Sync.Range(r.Context(), caller, in.ConvID, in.FromSeq)
	if errors.Is(err, appchat.ErrForbidden) {
		writeErr(w, http.StatusForbidden, proto.CodeForbidden, "")
		return
	}
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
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
	res := proto.SyncResultMsg{ConvID: in.ConvID, FromSeq: in.FromSeq, Messages: msgs,
		More: cut || len(rows) == proto.SyncPageSize}
	// Only the page that catches the client up carries the snapshot (decision 19). Best-effort:
	// a Redis error costs the snapshot, not the messages.
	if !res.More {
		if rcpts, err := rt.cfg.Sync.Receipts(r.Context(), caller, in.ConvID); err == nil {
			res.Receipts = ReceiptsToContract(rcpts)
		}
		// The byte budget covers messages only; a group with thousands of receipt holders could
		// still push the final page past MaxFrame and bring the S1 lockout back. The snapshot is
		// best-effort repair, so an oversized one is dropped rather than the page (ZL-M6 review).
		if b, err := json.Marshal(res); err != nil || len(b)+1 > proto.MaxFrame {
			res.Receipts = nil
		}
	}
	writeJSON(w, http.StatusOK, res)
}

// pageByBytes keeps the longest prefix of msgs whose JSON encoding fits in budget bytes, and
// reports whether it had to cut (ZL-M6, audit S1). Without it a page of 200 rows could encode to
// more than MaxFrame: the CS could never write that frame, closed the socket, and the client
// asked for the same page again on every reconnect. Two rules make it safe:
//   - sizes come from json.Marshal, the encoder the CS writes the frame with, so escaping
//     ('"' → 2 bytes, '<' → 6) is counted exactly as it will be sent;
//   - the first message is always kept, even alone over budget (a body is at most ~25 KiB
//     encoded), because an empty page would never move the client's cursor.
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

// handleInbox returns the sidebar (SYNC_CONVERSATIONS): conversations, last seq, unread.
// The first thing a cold-starting desktop asks for (artifact §5 "Cold start").
func (rt *Handler) handleInbox(w http.ResponseWriter, r *http.Request) {
	user, device, ok := identity(r)
	if !ok {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	items, err := rt.cfg.Inbox.List(r.Context(), identitydom.Caller{User: user, Device: device})
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
		return
	}
	writeJSON(w, http.StatusOK, proto.InboxResultMsg{Items: InboxItemsToContract(items)})
}

// writeJSON and writeErr are the httpx writers under the names every handler here uses.
func writeJSON(w http.ResponseWriter, status int, v any) { httpx.WriteJSON(w, status, v) }

// writeErr: see writeJSON. ref is the client_msg_id of a failed SEND, "" otherwise.
func writeErr(w http.ResponseWriter, status int, code, ref string) {
	httpx.WriteErr(w, status, proto.ErrorMsg{Code: code, Ref: ref})
}
