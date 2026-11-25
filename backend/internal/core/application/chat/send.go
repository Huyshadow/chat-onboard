package chat

import (
	"context"
	"errors"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/identity"
	"github.com/huydang/backend/internal/domain/queue"
)

// Batch limits (diagram "Send/sync/receipts v2": a SEND_BATCH holds at most 12 messages or 64 KB).
const (
	MaxBatchMessages = 12
	MaxBatchBytes    = 64 << 10
)

// Outcome statuses of one message in an ACK_BATCH. RATE_LIMITED is decided by the CS before the
// batch reaches a core.
const (
	StatusOK          = "OK"
	StatusDup         = "DUP"
	StatusRejected    = "REJECTED"
	StatusRateLimited = "RATE_LIMITED"
)

// Codes of a REJECTED message. Rejected is final: the client marks that message failed.
const (
	CodeForbidden          = "forbidden"
	CodeBadRequest         = "bad_request"
	CodeNotAllowed         = "not_allowed"
	CodeAttachmentUnusable = "attachment_unusable"
)

// SendOutcome is one message's line of the ACK_BATCH.
type SendOutcome struct {
	ClientMsgID string
	Status      string
	ServerID    int64
	TS          int64
	Code        string
}

// SendDeps are the collaborators of the SEND_BATCH use case; every field is a port.
type SendDeps struct {
	Members     Membership
	Modes       EncryptionModes
	Attachments Attachments
	IDs         IDs
	Targets     Targets
	Store       MessageSaver
	Wake        FanoutWaker
}

// SendService is the SEND_BATCH use case: authorize, mint, save with fan-out tasks, wake the
// worker. Any core runs it for any conversation (no owner, no forwarding).
type SendService struct {
	d     SendDeps
	modes *modes
}

// NewSendService builds the use case.
func NewSendService(d SendDeps) *SendService {
	return &SendService{d: d, modes: newModes(d.Modes)}
}

// ExecuteBatch implements SEND_BATCH → ACK_BATCH for one conversation. Messages are saved one
// after the other in batch order, so their server_ids follow the order the user typed them.
//
// A whole-batch error means nothing more can be said: ErrBadRequest (shape, final), ErrForbidden
// (revoked device or disabled user, final) or ErrRetry (a transient failure: the client resends
// the SAME batch, and the messages that did commit come back DUP with their first server_id).
// Otherwise every message gets its own outcome: OK or DUP with a server_id, or REJECTED with a
// code, which fails only that message.
func (s *SendService) ExecuteBatch(ctx context.Context, caller identity.Caller, conv int64, msgs []chat.NewMessage) ([]SendOutcome, error) {
	if !validBatch(conv, msgs) {
		return nil, ErrBadRequest
	}
	out := make([]SendOutcome, len(msgs))
	ok, err := s.d.Members.IsMember(ctx, conv, caller.User)
	if err != nil {
		return nil, ErrRetry
	}
	if !ok {
		for i, m := range msgs {
			out[i] = rejected(m, CodeForbidden)
		}
		return out, nil
	}
	sender := queue.Device{User: caller.User, Device: caller.Device}
	parts, err := s.d.Targets.TargetPartitions(ctx, conv, sender)
	if err != nil {
		return nil, ErrRetry
	}
	woke := false
	defer func() {
		// Wake once for the batch, after the last commit, and also when a later message failed:
		// the ones before it are committed and must not wait for the next poll.
		if woke && len(parts) > 0 {
			s.d.Wake.Wake(parts)
		}
	}()
	for i, m := range msgs {
		m.SenderUser, m.SenderDevice = caller.User, caller.Device
		o, err := s.one(ctx, m, parts)
		if err != nil {
			return nil, err
		}
		out[i] = o
		woke = woke || o.Status == StatusOK
	}
	return out, nil
}

// one runs the per-message checks and the save. The checks run in this order, and a later one
// never runs after an earlier one failed: encryption mode, attachment, save.
func (s *SendService) one(ctx context.Context, m chat.NewMessage, parts []int) (SendOutcome, error) {
	// An E2EE conversation takes only sealed messages (ZL-M7 A10). Recalls carry no content and pass.
	if m.Kind == "" && len(m.Sealed) == 0 {
		on, err := s.modes.isE2EE(ctx, m.ConvID)
		if err != nil {
			return SendOutcome{}, ErrRetry
		}
		if on {
			return rejected(m, CodeBadRequest), nil
		}
	}
	// What gets stored is the server's version of the attachment (ZL-M3).
	if m.Attachment != nil {
		att, err := s.d.Attachments.AttachmentFor(ctx, m.SenderUser, *m.Attachment)
		if errors.Is(err, ErrAttachmentUnusable) {
			return rejected(m, CodeAttachmentUnusable), nil
		}
		if err != nil {
			return SendOutcome{}, ErrRetry
		}
		m.Attachment = &att
	}
	id, err := s.d.IDs.Next()
	if err != nil {
		return SendOutcome{}, ErrRetry
	}
	saved, dup, err := s.d.Store.Save(ctx, m, id, parts)
	switch {
	case errors.Is(err, chat.ErrNotAllowed):
		return rejected(m, CodeNotAllowed), nil
	case errors.Is(err, chat.ErrIDReused):
		return rejected(m, CodeBadRequest), nil
	case errors.Is(err, chat.ErrUserDisabled), errors.Is(err, chat.ErrDeviceRevoked):
		return SendOutcome{}, ErrForbidden
	case err != nil:
		return SendOutcome{}, ErrRetry
	}
	status := StatusOK
	if dup {
		status = StatusDup
	}
	return SendOutcome{ClientMsgID: m.ClientMsgID, Status: status, ServerID: saved.ServerID, TS: saved.TS}, nil
}

func rejected(m chat.NewMessage, code string) SendOutcome {
	return SendOutcome{ClientMsgID: m.ClientMsgID, Status: StatusRejected, Code: code}
}

// validBatch checks the batch's shape: 1-12 messages of this conversation, at most 64 KB of
// content in all, each one valid on its own.
func validBatch(conv int64, msgs []chat.NewMessage) bool {
	if len(msgs) == 0 || len(msgs) > MaxBatchMessages {
		return false
	}
	size := 0
	for _, m := range msgs {
		if m.ConvID != conv || !chat.ValidSend(m) {
			return false
		}
		size += len(m.Body) + len(m.Sealed)
	}
	return size <= MaxBatchBytes
}
