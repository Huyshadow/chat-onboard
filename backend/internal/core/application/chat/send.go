package chat

import (
	"context"
	"errors"
	"log/slog"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/domain/identity"
)

// SendCommand is one authenticated SEND. Forwarded is true when another core already routed it
// here, so this core must never route it a second time.
type SendCommand struct {
	Caller    identity.Caller
	Message   chat.NewMessage
	Forwarded bool
}

// SendResult is what the caller needs for its ACK.
type SendResult struct {
	ClientMsgID, ServerMsgID string
	ConvID, Seq, TS          int64
	EventSeq                 int64 // the message_created event (RF-1: a v4 client's cursor passes it)
	// Pts and PtsCount (v5): where the message landed in the CALLER's update log; the sending
	// device gets no push of its own message, so its ACK carries this. 0 if the log rows are gone.
	Pts, PtsCount int64
}

// SendDeps are the collaborators of the SEND use case; every field is a port or the Sequencer.
type SendDeps struct {
	Node        string
	Members     Membership
	Modes       EncryptionModes
	Attachments Attachments
	Owners      Ownership
	Epochs      PartitionEpochs
	Seq         *Sequencer
	Forward     Forwarder
	Deliver     DeliveryScheduler
}

// SendService is the SEND use case: authorize, route, commit, schedule delivery.
type SendService struct {
	d     SendDeps
	modes *modes
}

// NewSendService builds the use case.
func NewSendService(d SendDeps) *SendService {
	return &SendService{d: d, modes: newModes(d.Modes)}
}

// Execute implements SEND → ACK. The caller has already validated the shape of the request. The
// checks run in this order, and a later one never runs after an earlier one failed: membership,
// encryption mode, attachment, ownership, append, delivery.
func (s *SendService) Execute(ctx context.Context, cmd SendCommand) (SendResult, error) {
	m := cmd.Message
	m.SenderUser, m.SenderDevice = cmd.Caller.User, cmd.Caller.Device

	ok, err := s.d.Members.IsMember(ctx, m.ConvID, cmd.Caller.User)
	if err != nil {
		return SendResult{}, ErrRetry
	}
	if !ok {
		return SendResult{}, ErrForbidden
	}

	// An E2EE conversation takes only sealed messages (ZL-M7 A10). A plaintext message there is
	// refused: final for the client (it marks that one message failed). Recalls carry no
	// content and pass.
	if m.Kind == "" && len(m.Sealed) == 0 {
		on, err := s.modes.isE2EE(ctx, m.ConvID)
		if err != nil {
			return SendResult{}, ErrRetry
		}
		if on {
			return SendResult{}, ErrBadRequest
		}
	}

	// The attachment is checked and rewritten HERE, on whichever core received the SEND, and
	// again on the owner if we forward. What gets stored is the server's version (ZL-M3).
	if m.Attachment != nil {
		att, err := s.d.Attachments.AttachmentFor(ctx, cmd.Caller.User, *m.Attachment)
		if errors.Is(err, ErrAttachmentUnusable) {
			return SendResult{}, ErrAttachmentUnusable
		}
		if err != nil {
			return SendResult{}, ErrRetry
		}
		m.Attachment = &att
	}
	cmd.Message = m

	p := conversation.PartitionOf(m.ConvID)
	epoch, mine := s.d.Owners.Epoch(p)
	if !mine {
		owner, found, err := s.d.Owners.Owner(ctx, p)
		switch {
		case err != nil:
			return SendResult{}, err
		case found && owner.Node != s.d.Node:
			// A forwarded request that lands on a non-owner means ownership moved mid-flight.
			// Forwarding again could ping-pong between cores; give up and let the client retry.
			if cmd.Forwarded {
				return SendResult{}, ErrRetry
			}
			return s.d.Forward.Send(ctx, owner, cmd)
		case found:
			// Redis says we own it but we don't think so: we just lost it. Don't guess.
			return SendResult{}, ErrRetry
		}
		epoch, mine, err = s.d.Owners.TryAcquireWithinShare(ctx, p)
		if err != nil || !mine {
			return SendResult{}, ErrRetry
		}
	}

	msg, _, err := s.d.Seq.Append(ctx, epoch, m)
	if errors.Is(err, conversation.ErrFenced) {
		seen, perr := s.d.Epochs.PartitionEpoch(ctx, p)
		if perr == nil {
			perr = s.d.Owners.Fenced(ctx, p, epoch, seen)
		}
		slog.Warn("fenced", "partition", p, "epoch", epoch, "pg_epoch", seen, "heal_err", perr)
		return SendResult{}, ErrRetry
	}
	if err != nil {
		return SendResult{}, err
	}
	// Fan out now, even for a duplicate: if the first attempt committed but its fan-out never ran
	// (core crashed right after COMMIT), this retry is the only thing that will bump the
	// receivers' inbox pointers and pushes their updates (repeats are harmless: Bump is a max-merge,
	// the CS and the client drop a pts they already have).
	s.d.Deliver.Schedule(ctx, msg)
	own := msg.Pts[cmd.Caller.User]
	return SendResult{ClientMsgID: m.ClientMsgID, ServerMsgID: msg.ServerMsgID,
		ConvID: msg.ConvID, Seq: msg.ServerID, TS: msg.TS, EventSeq: msg.EventSeq, Pts: own.Pts, PtsCount: own.PtsCount}, nil
}
