package chat

import (
	"net/http"

	"errors"

	"github.com/huydang/backend/internal/contract/proto"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
)

// errRetry marks failures where the client should simply resend: nothing harmful happened,
// and dedupe makes the resend safe. It maps to HTTP 503 + code "retry".
var errRetry = appchat.ErrRetry

// errBadRequest marks a request that will never succeed as sent (HTTP 400).
var errBadRequest = appchat.ErrBadRequest

// statusFor maps a SEND failure to its HTTP status and ERROR body: the one table of the core's
// answer contract (ZL-M6, audit Q1; it used to be a ladder of five ifs). forward reads answers
// back with errorFromOwner, its exact inverse, and TestStatusForRoundTrip pins the pair:
//
//	out of order (expect N)  409 out_of_order + expect   final verdict, client renumbers/goes back
//	not allowed (recall)     409 not_allowed             final, client drops the message
//	not a member             403 forbidden               final
//	user disabled (ZL-M9)    403 user_disabled           final, client drops the message
//	device revoked (ZL-M9)   403 device_revoked          final, client drops the message
//	id reused (v5, F3)       400 id_reused               final, the id belongs to another conversation
//	bad request              400 bad_request             final, client drops the message
//	retry                    503 retry                   resend, dedupe makes it safe
//	anything else            500 retry                   logged; resend
func statusFor(err error, ref string) (int, proto.ErrorMsg) {
	var ooo *chat.OutOfOrderError
	switch {
	case errors.As(err, &ooo):
		return http.StatusConflict, proto.ErrorMsg{Code: proto.CodeOutOfOrder, Ref: ref, Expect: ooo.Expect}
	case errors.Is(err, chat.ErrNotAllowed):
		return http.StatusConflict, proto.ErrorMsg{Code: proto.CodeNotAllowed, Ref: ref}
	case errors.Is(err, chat.ErrUserDisabled):
		return http.StatusForbidden, proto.ErrorMsg{Code: proto.CodeUserDisabled, Ref: ref}
	case errors.Is(err, chat.ErrDeviceRevoked):
		return http.StatusForbidden, proto.ErrorMsg{Code: proto.CodeDeviceRevoked, Ref: ref}
	case errors.Is(err, appchat.ErrForbidden):
		return http.StatusForbidden, proto.ErrorMsg{Code: proto.CodeForbidden, Ref: ref}
	case errors.Is(err, chat.ErrIDReused):
		return http.StatusBadRequest, proto.ErrorMsg{Code: proto.CodeIDReused, Ref: ref}
	case errors.Is(err, errBadRequest), errors.Is(err, appchat.ErrAttachmentUnusable):
		return http.StatusBadRequest, proto.ErrorMsg{Code: proto.CodeBadRequest, Ref: ref}
	case errors.Is(err, errRetry):
		return http.StatusServiceUnavailable, proto.ErrorMsg{Code: proto.CodeRetry, Ref: ref}
	}
	return http.StatusInternalServerError, proto.ErrorMsg{Code: proto.CodeRetry, Ref: ref}
}

// errorFromOwner turns the owner core's non-200 answer to a forwarded SEND back into the error
// statusFor made it from. The owner's verdict is final and must reach the client unchanged:
// turning "out of order, expect 7" into a generic retry would leave it resending blindly.
func errorFromOwner(status int, e proto.ErrorMsg) error {
	switch {
	case status == http.StatusConflict && e.Code == proto.CodeOutOfOrder:
		return &chat.OutOfOrderError{Expect: e.Expect}
	case status == http.StatusConflict && e.Code == proto.CodeNotAllowed:
		return chat.ErrNotAllowed
	case status == http.StatusForbidden && e.Code == proto.CodeUserDisabled:
		return chat.ErrUserDisabled
	case status == http.StatusForbidden && e.Code == proto.CodeDeviceRevoked:
		return chat.ErrDeviceRevoked
	case status == http.StatusBadRequest && e.Code == proto.CodeIDReused:
		return chat.ErrIDReused
	case status == http.StatusConflict || status == http.StatusBadRequest:
		return errBadRequest
	}
	return errRetry
}
