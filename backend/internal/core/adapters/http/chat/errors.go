package chat

import (
	"errors"
	"net/http"

	"github.com/huydang/backend/internal/contract/proto"
	appchat "github.com/huydang/backend/internal/core/application/chat"
)

// statusFor maps a use-case error to the HTTP status and ERROR the CS relays. forbidden and
// bad_request are final; retry is safe to resend (dedupe makes a resent batch harmless); evicted
// sends the device to history.
func statusFor(err error) (int, proto.ErrorMsg) {
	switch {
	case errors.Is(err, appchat.ErrForbidden):
		return http.StatusForbidden, proto.ErrorMsg{Code: proto.CodeForbidden}
	case errors.Is(err, appchat.ErrBadRequest):
		return http.StatusBadRequest, proto.ErrorMsg{Code: proto.CodeBadRequest}
	case errors.Is(err, appchat.ErrEvicted):
		return http.StatusGone, proto.ErrorMsg{Code: proto.CodeEvicted}
	case errors.Is(err, appchat.ErrRetry):
		return http.StatusServiceUnavailable, proto.ErrorMsg{Code: proto.CodeRetry}
	}
	return http.StatusInternalServerError, proto.ErrorMsg{Code: proto.CodeRetry}
}
