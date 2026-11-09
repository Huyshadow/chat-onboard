// Package keys is the E2EE key directory and mailbox over HTTP, /keys/* on every core (ZL-M7 A10,
// learning/chat/E2EE.md §4). Like /media, clients call it directly (the base URL is
// HELLO_OK.media), not through the CS, and it identifies them the same way (auth.Caller: the
// device token when CHAT_AUTH_SECRET is set).
//
//	POST /keys/publish            register this device's identity + signed prekey, add one-time prekeys
//	POST /keys/bundle             {user} → one bundle per device of user, each with a popped one-time prekey
//	GET  /keys/count              how many one-time prekeys this device has left
//	GET  /keys/devices/{user}     a user's device identities, nothing popped (for safety numbers)
//	GET  /keys/conv/{id}          E2EE mode + every member device's identity (members only)
//	POST /keys/conv/{id}/enable   switch the conversation to E2EE from the next seq (members only)
//	POST /keys/mail               queue sealed items for devices (sender-key distribution)
//	GET  /keys/mail               this device's queued items; POST /keys/mail/ack {ids} deletes them
//
// The mailbox replaces the KEYMAIL frame E2EE.md proposed: a sender posts the distribution
// messages BEFORE the first message they unlock, so a recipient that sees an unknown sender key
// finds it here, and no new frame type exists that a v1 socket could ever receive.
package keys

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/huydang/backend/internal/contract/proto"
	appidentity "github.com/huydang/backend/internal/core/application/identity"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/httpx"
)

// Config is what the handler needs.
type Config struct {
	Keys *appidentity.KeyService
	Mail *appidentity.MailService
	// AuthSecret is CHAT_AUTH_SECRET (nil = trusting demo).
	AuthSecret []byte
}

// Handler serves /keys/*. It holds no state.
type Handler struct{ cfg Config }

// New builds the handler.
func New(cfg Config) *Handler { return &Handler{cfg: cfg} }

// Handler mounts the endpoints.
func (h *Handler) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /keys/publish", h.handlePublish)
	mux.HandleFunc("POST /keys/bundle", h.handleBundle)
	mux.HandleFunc("GET /keys/count", h.handleCount)
	mux.HandleFunc("GET /keys/devices/{user}", h.handleDevices)
	mux.HandleFunc("GET /keys/conv/{id}", h.handleConv)
	mux.HandleFunc("POST /keys/conv/{id}/enable", h.handleEnable)
	mux.HandleFunc("POST /keys/mail", h.handlePostMail)
	mux.HandleFunc("GET /keys/mail", h.handleGetMail)
	mux.HandleFunc("POST /keys/mail/ack", h.handleAck)
	return mux
}

// caller identifies the client or writes the refusal.
func (h *Handler) caller(w http.ResponseWriter, r *http.Request) (appidentity.Caller, bool) {
	user, device, err := auth.Caller(h.cfg.AuthSecret, r)
	switch {
	case errors.Is(err, auth.ErrNoIdentity):
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
	case err != nil:
		fail(w, http.StatusUnauthorized, proto.CodeForbidden)
	}
	return appidentity.Caller{User: user, Device: device}, err == nil
}

func (h *Handler) handlePublish(w http.ResponseWriter, r *http.Request) {
	c, ok := h.caller(w, r)
	if !ok {
		return
	}
	var in proto.PublishKeysReq
	if httpx.DecodeBody(r, &in) != nil {
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
		return
	}
	opks := make([]appidentity.PreKey, 0, len(in.OPKs))
	for _, p := range in.OPKs {
		opks = append(opks, appidentity.PreKey{ID: int64(p.ID), Pub: p.Pub})
	}
	err := h.cfg.Keys.Publish(r.Context(), c, appidentity.PublishInput{IKSig: in.Identity.Sign, IKDH: in.Identity.DH,
		SPKID: int64(in.SPKID), SPK: in.SPK, SPKSig: in.SPKSig, OPKs: opks})
	if err != nil {
		answer(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) handleBundle(w http.ResponseWriter, r *http.Request) {
	if _, ok := h.caller(w, r); !ok {
		return
	}
	var in proto.BundleReq
	if httpx.DecodeBody(r, &in) != nil {
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
		return
	}
	bs, err := h.cfg.Keys.Bundles(r.Context(), in.User, in.Device)
	if err != nil {
		answer(w, err)
		return
	}
	out := proto.BundleResp{}
	for _, b := range bs {
		kb := bundle(b.DeviceKeys)
		if b.OPK != nil {
			kb.OPK = &proto.PreKeyPub{ID: uint32(b.OPK.ID), Pub: b.OPK.Pub}
		}
		out.Devices = append(out.Devices, kb)
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handler) handleDevices(w http.ResponseWriter, r *http.Request) {
	if _, ok := h.caller(w, r); !ok {
		return
	}
	devs, err := h.cfg.Keys.Devices(r.Context(), r.PathValue("user"))
	if err != nil {
		answer(w, err)
		return
	}
	out := proto.BundleResp{Devices: []proto.KeyBundle{}}
	for _, d := range devs {
		out.Devices = append(out.Devices, identityOnly(d))
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handler) handleCount(w http.ResponseWriter, r *http.Request) {
	c, ok := h.caller(w, r)
	if !ok {
		return
	}
	n, err := h.cfg.Keys.Count(r.Context(), c)
	if err != nil {
		answer(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]int{"count": n})
}

// convID parses the conversation id of the path; an unparsable one is 0, which the use case
// refuses as a bad request after the caller was identified.
func convID(r *http.Request) int64 {
	conv, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		return 0
	}
	return conv
}

func (h *Handler) handleConv(w http.ResponseWriter, r *http.Request) {
	c, ok := h.caller(w, r)
	if !ok {
		return
	}
	ck, err := h.cfg.Keys.Conv(r.Context(), c, convID(r))
	if err != nil {
		answer(w, err)
		return
	}
	out := proto.ConvKeysResp{E2EE: ck.E2EE, Since: ck.Since}
	for _, d := range ck.Devices {
		out.Devices = append(out.Devices, identityOnly(d))
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handler) handleEnable(w http.ResponseWriter, r *http.Request) {
	c, ok := h.caller(w, r)
	if !ok {
		return
	}
	since, err := h.cfg.Keys.Enable(r.Context(), c, convID(r))
	if err != nil {
		answer(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]int64{"since": since})
}

func (h *Handler) handlePostMail(w http.ResponseWriter, r *http.Request) {
	c, ok := h.caller(w, r)
	if !ok {
		return
	}
	var in proto.MailReq
	if httpx.DecodeBody(r, &in) != nil {
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
		return
	}
	items := make([]appidentity.Outgoing, 0, len(in.Items))
	for _, m := range in.Items {
		items = append(items, appidentity.Outgoing{ToUser: m.ToUser, ToDevice: m.ToDevice, Sealed: m.Sealed})
	}
	if err := h.cfg.Mail.Post(r.Context(), c, items); err != nil {
		answer(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) handleGetMail(w http.ResponseWriter, r *http.Request) {
	c, ok := h.caller(w, r)
	if !ok {
		return
	}
	ms, err := h.cfg.Mail.Fetch(r.Context(), c)
	if err != nil {
		answer(w, err)
		return
	}
	out := proto.MailReq{Items: []proto.MailItem{}}
	for _, m := range ms {
		out.Items = append(out.Items, proto.MailItem{ID: m.ID, FromUser: m.FromUser, FromDevice: m.FromDevice, Sealed: m.Sealed})
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handler) handleAck(w http.ResponseWriter, r *http.Request) {
	c, ok := h.caller(w, r)
	if !ok {
		return
	}
	var in proto.MailAck
	if httpx.DecodeBody(r, &in) != nil {
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
		return
	}
	if err := h.cfg.Mail.Ack(r.Context(), c, in.IDs); err != nil {
		answer(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
