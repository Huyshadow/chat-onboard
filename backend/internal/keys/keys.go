// Package keys is the E2EE key directory and mailbox, /keys/* on every core (ZL-M7 A10,
// learning/chat/E2EE.md §4). Like /media, clients call it directly over HTTP (the base URL is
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
	"log/slog"
	"net/http"
	"strconv"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/httpx"
	"github.com/huydang/backend/internal/store"
)

// Limits on what one request may store: a prekey batch, a mail batch, one item.
const (
	maxOPKs     = 200
	maxMail     = 1000
	maxMailItem = 16 << 10
)

// Service serves /keys/*.
type Service struct {
	st     *store.Store
	secret []byte
}

// New builds the service; secret is CHAT_AUTH_SECRET (nil = trusting demo).
func New(st *store.Store, secret []byte) *Service { return &Service{st: st, secret: secret} }

// Handler mounts the endpoints.
func (s *Service) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /keys/publish", s.handlePublish)
	mux.HandleFunc("POST /keys/bundle", s.handleBundle)
	mux.HandleFunc("GET /keys/count", s.handleCount)
	mux.HandleFunc("GET /keys/devices/{user}", s.handleDevices)
	mux.HandleFunc("GET /keys/conv/{id}", s.handleConv)
	mux.HandleFunc("POST /keys/conv/{id}/enable", s.handleEnable)
	mux.HandleFunc("POST /keys/mail", s.handlePostMail)
	mux.HandleFunc("GET /keys/mail", s.handleGetMail)
	mux.HandleFunc("POST /keys/mail/ack", s.handleAck)
	return mux
}

// caller identifies the client or writes the refusal.
func (s *Service) caller(w http.ResponseWriter, r *http.Request) (user, device string, ok bool) {
	user, device, err := auth.Caller(s.secret, r)
	switch {
	case errors.Is(err, auth.ErrNoIdentity):
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
	case err != nil:
		fail(w, http.StatusUnauthorized, proto.CodeForbidden)
	}
	return user, device, err == nil
}

// handlePublish registers the caller's device. The identity comes from the caller, never from
// the body: a client can publish keys only for itself.
func (s *Service) handlePublish(w http.ResponseWriter, r *http.Request) {
	user, device, ok := s.caller(w, r)
	if !ok {
		return
	}
	var in proto.PublishKeysReq
	if httpx.DecodeBody(r, &in) != nil || len(in.Identity.Sign) != 32 || len(in.Identity.DH) != 32 ||
		len(in.SPK) != 32 || len(in.SPKSig) != 64 || len(in.OPKs) > maxOPKs {
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
		return
	}
	opks := make([]store.PreKey, 0, len(in.OPKs))
	for _, p := range in.OPKs {
		if len(p.Pub) != 32 {
			fail(w, http.StatusBadRequest, proto.CodeBadRequest)
			return
		}
		opks = append(opks, store.PreKey{ID: int64(p.ID), Pub: p.Pub})
	}
	err := s.st.PublishKeys(r.Context(), store.DeviceKeys{User: user, Device: device, IKSig: in.Identity.Sign,
		IKDH: in.Identity.DH, SPKID: int64(in.SPKID), SPK: in.SPK, SPKSig: in.SPKSig}, opks)
	if err != nil {
		retry(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleBundle returns every device bundle of the requested user, each with a popped prekey.
func (s *Service) handleBundle(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.caller(w, r); !ok {
		return
	}
	var in proto.BundleReq
	if httpx.DecodeBody(r, &in) != nil || in.User == "" {
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
		return
	}
	bs, err := s.st.Bundles(r.Context(), in.User, in.Device)
	if errors.Is(err, store.ErrNoDevice) {
		fail(w, http.StatusNotFound, proto.CodeBadRequest)
		return
	}
	if err != nil {
		retry(w, err)
		return
	}
	out := proto.BundleResp{}
	for _, b := range bs {
		kb := wire(b.DeviceKeys)
		if b.OPK != nil {
			kb.OPK = &proto.PreKeyPub{ID: uint32(b.OPK.ID), Pub: b.OPK.Pub}
		}
		out.Devices = append(out.Devices, kb)
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// wire converts a stored device to its bundle shape (without a one-time prekey).
func wire(d store.DeviceKeys) proto.KeyBundle {
	return proto.KeyBundle{User: d.User, Device: d.Device, Identity: proto.IdentityKey{Sign: d.IKSig, DH: d.IKDH},
		SPKID: uint32(d.SPKID), SPK: d.SPK, SPKSig: d.SPKSig}
}

// handleDevices lists a user's device identities (no prekeys).
func (s *Service) handleDevices(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.caller(w, r); !ok {
		return
	}
	devs, err := s.st.Devices(r.Context(), r.PathValue("user"))
	if err != nil {
		retry(w, err)
		return
	}
	out := proto.BundleResp{Devices: []proto.KeyBundle{}}
	for _, d := range devs {
		out.Devices = append(out.Devices, proto.KeyBundle{User: d.User, Device: d.Device,
			Identity: proto.IdentityKey{Sign: d.IKSig, DH: d.IKDH}})
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// handleCount answers how many one-time prekeys the caller has left.
func (s *Service) handleCount(w http.ResponseWriter, r *http.Request) {
	user, device, ok := s.caller(w, r)
	if !ok {
		return
	}
	n, err := s.st.PreKeyCount(r.Context(), user, device)
	if err != nil {
		retry(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]int{"count": n})
}

// member parses the conversation id and checks the caller is in it. Non-members get 404, so
// the answer doesn't confirm the conversation exists.
func (s *Service) member(w http.ResponseWriter, r *http.Request) (int64, bool) {
	user, _, ok := s.caller(w, r)
	if !ok {
		return 0, false
	}
	conv, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || conv <= 0 {
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
		return 0, false
	}
	in, err := s.st.IsMember(r.Context(), conv, user)
	if err != nil {
		retry(w, err)
		return 0, false
	}
	if !in {
		fail(w, http.StatusNotFound, proto.CodeForbidden)
		return 0, false
	}
	return conv, true
}

// handleConv lists the conversation's mode and member devices.
func (s *Service) handleConv(w http.ResponseWriter, r *http.Request) {
	conv, ok := s.member(w, r)
	if !ok {
		return
	}
	since, on, err := s.st.E2EESince(r.Context(), conv)
	if err != nil {
		retry(w, err)
		return
	}
	devs, err := s.st.ConvDevices(r.Context(), conv)
	if err != nil {
		retry(w, err)
		return
	}
	out := proto.ConvKeysResp{E2EE: on, Since: since}
	for _, d := range devs {
		out.Devices = append(out.Devices, proto.KeyBundle{User: d.User, Device: d.Device,
			Identity: proto.IdentityKey{Sign: d.IKSig, DH: d.IKDH}})
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// handleEnable switches the conversation to E2EE (idempotent, one-way).
func (s *Service) handleEnable(w http.ResponseWriter, r *http.Request) {
	conv, ok := s.member(w, r)
	if !ok {
		return
	}
	since, err := s.st.EnableE2EE(r.Context(), conv)
	if err != nil {
		retry(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]int64{"since": since})
}

// handlePostMail queues sealed items from the caller. The sender is the caller, whatever the
// body says, so a recipient can trust who a pairwise session belongs to.
func (s *Service) handlePostMail(w http.ResponseWriter, r *http.Request) {
	user, device, ok := s.caller(w, r)
	if !ok {
		return
	}
	var in proto.MailReq
	if httpx.DecodeBody(r, &in) != nil || len(in.Items) == 0 || len(in.Items) > maxMail {
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
		return
	}
	items := make([]store.Mail, 0, len(in.Items))
	for _, m := range in.Items {
		if m.ToUser == "" || m.ToDevice == "" || len(m.Sealed) == 0 || len(m.Sealed) > maxMailItem {
			fail(w, http.StatusBadRequest, proto.CodeBadRequest)
			return
		}
		items = append(items, store.Mail{ToUser: m.ToUser, ToDevice: m.ToDevice, FromUser: user, FromDevice: device, Sealed: m.Sealed})
	}
	if err := s.st.PostMail(r.Context(), items); err != nil {
		retry(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleGetMail returns the caller's queued items.
func (s *Service) handleGetMail(w http.ResponseWriter, r *http.Request) {
	user, device, ok := s.caller(w, r)
	if !ok {
		return
	}
	ms, err := s.st.FetchMail(r.Context(), user, device)
	if err != nil {
		retry(w, err)
		return
	}
	out := proto.MailReq{Items: []proto.MailItem{}}
	for _, m := range ms {
		out.Items = append(out.Items, proto.MailItem{ID: m.ID, FromUser: m.FromUser, FromDevice: m.FromDevice, Sealed: m.Sealed})
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// handleAck deletes the caller's items up to an id.
func (s *Service) handleAck(w http.ResponseWriter, r *http.Request) {
	user, device, ok := s.caller(w, r)
	if !ok {
		return
	}
	var in proto.MailAck
	if httpx.DecodeBody(r, &in) != nil || len(in.IDs) == 0 || len(in.IDs) > maxMail {
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
		return
	}
	if err := s.st.AckMail(r.Context(), user, device, in.IDs); err != nil {
		retry(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// fail writes an error answer with one of the existing codes.
func fail(w http.ResponseWriter, status int, code string) {
	httpx.WriteJSON(w, status, proto.ErrorMsg{Code: code})
}

// retry logs an unexpected error and answers 503 "retry".
func retry(w http.ResponseWriter, err error) {
	slog.Error("keys request failed", "err", err)
	fail(w, http.StatusServiceUnavailable, proto.CodeRetry)
}
