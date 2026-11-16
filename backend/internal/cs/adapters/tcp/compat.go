package tcp

import (
	"fmt"

	"github.com/huydang/backend/internal/contract/proto"
)

// forV1 rewrites a message for a v1 socket, which knows nothing of recalls. Without this an
// old client shows a recall as an empty bubble, and a recalled original as another one. The
// rewrite happens on the CS, the only place that knows each socket's version.
func forV1(m proto.Message) proto.Message {
	switch {
	case m.Kind == proto.KindRecall:
		m.Body = fmt.Sprintf("(message #%d recalled)", m.RefSeq)
		m.Kind, m.RefSeq = "", 0
	case m.Recalled:
		m.Body, m.Recalled = "(message recalled)", false
	}
	return m
}

// forPreV3 rewrites an end-to-end encrypted message for a v1 or v2 socket (ZL-M7 E4): the
// ciphertext is dropped (the client couldn't open it and doesn't know the field) and the body
// says why. The message keeps its seq, so the client's gap detection sees no hole: dropping the
// message instead would make DeskFlow SYNC forever toward a seq that never comes.
func forPreV3(m proto.Message) proto.Message {
	if len(m.Sealed) > 0 {
		m.Body, m.Sealed = proto.SealedPlaceholder, nil
	}
	return m
}

// errorForV1 rewrites an ERROR for a v1 socket (ZL-M6): rate_limited becomes retry. DeskFlow (v1)
// marks a SEND failed for good on any code but "retry", so a code it doesn't know would make a
// user's message fail just for being typed fast.
//
// user_disabled and device_revoked (ZL-M9) become forbidden: DeskFlow already treats that as final,
// which is exactly what these are, and it has no wording for the new codes.
//
// unauthenticated stays bad_request (what a refused HELLO always was); session_revoked and
// token_expired end a socket the user may not sign back into on their own, which is forbidden to
// a client that only knows the old codes.
func errorForV1(e proto.ErrorMsg) proto.ErrorMsg {
	switch e.Code {
	case proto.CodeRateLimited:
		e.Code, e.RetryAfterMs = proto.CodeRetry, 0
	case proto.CodeUserDisabled, proto.CodeDeviceRevoked, proto.CodeSessionRevoked, proto.CodeTokenExpired:
		e.Code = proto.CodeForbidden
	case proto.CodeUnauthenticated:
		e.Code = proto.CodeBadRequest
	}
	return e
}

// syncForV1 applies forV1 to a SYNC page.
func syncForV1(r *proto.SyncResultMsg) {
	r.Receipts = nil
	for i := range r.Messages {
		r.Messages[i] = forV1(r.Messages[i])
	}
}

// syncForPreV3 applies forPreV3 to a SYNC page.
func syncForPreV3(r *proto.SyncResultMsg) {
	for i := range r.Messages {
		r.Messages[i] = forPreV3(r.Messages[i])
	}
}

// forPreV4 drops the Reaction Framing fields (RF-1) for a v1 to v3 socket, so its frames stay
// byte-for-byte what they were: the fields are omitempty, zero means absent.
func forPreV4(m proto.Message) proto.Message {
	m.EventSeq, m.Reactions, m.ReactionRevision = 0, nil, 0
	return m
}

// syncForPreV4 applies forPreV4 to a SYNC page.
func syncForPreV4(r *proto.SyncResultMsg) {
	for i := range r.Messages {
		r.Messages[i] = forPreV4(r.Messages[i])
	}
}
