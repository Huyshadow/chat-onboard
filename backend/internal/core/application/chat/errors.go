package chat

import (
	"errors"

	"github.com/huydang/backend/internal/domain/chat"
)

// ErrForbidden: the caller is not a member of the conversation.
var ErrForbidden = errors.New("forbidden")

// ErrBadRequest marks a request that will never succeed as sent.
var ErrBadRequest = errors.New("bad request")

// ErrRetry marks failures where the client should simply resend: nothing harmful happened, and
// dedupe makes the resend safe.
var ErrRetry = errors.New("retry")

// ErrAttachmentUnusable: the claimed attachment is not the caller's, not uploaded, or not ready.
var ErrAttachmentUnusable = chat.ErrAttachmentUnusable
