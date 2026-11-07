package keys

import (
	"errors"
	"log/slog"
	"net/http"

	"github.com/huydang/backend/internal/contract/proto"
	appidentity "github.com/huydang/backend/internal/core/application/identity"
	"github.com/huydang/backend/internal/platform/httpx"
)

// identityOnly maps a stored device to its bundle shape: identity keys only (no signed prekey).
func identityOnly(d appidentity.DeviceKeys) proto.KeyBundle {
	return proto.KeyBundle{User: d.User, Device: d.Device, Identity: proto.IdentityKey{Sign: d.IKSig, DH: d.IKDH}}
}

// bundle converts a stored device to its full bundle shape (without a one-time prekey).
func bundle(d appidentity.DeviceKeys) proto.KeyBundle {
	return proto.KeyBundle{User: d.User, Device: d.Device, Identity: proto.IdentityKey{Sign: d.IKSig, DH: d.IKDH},
		SPKID: uint32(d.SPKID), SPK: d.SPK, SPKSig: d.SPKSig}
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

// answer maps a use-case error to the status the contract has always used.
func answer(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, appidentity.ErrBadRequest):
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
	case errors.Is(err, appidentity.ErrNotMember):
		fail(w, http.StatusNotFound, proto.CodeForbidden)
	case errors.Is(err, appidentity.ErrNoDevice):
		fail(w, http.StatusNotFound, proto.CodeBadRequest)
	default:
		retry(w, err)
	}
}
