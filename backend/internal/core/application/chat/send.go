package chat

import (
	"context"
	"errors"
	"log/slog"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/domain/identity"
)

// SendBatchCommand is one authenticated SEND_BATCH (v6, spec §6.1): up to chat.MaxBatch messages
// of one conversation, in the order the client wants them stored. Forwarded is true when another
// core already routed it here, so this core must never route it a second time.
type SendBatchCommand struct {
	Caller    identity.Caller
	ConvID    int64
	Items     []chat.NewMessage
	Forwarded bool
}

// AckItem is the verdict on one message of the batch (OK / DUP / REJECTED), in the batch's order.
// For ok and dup it carries the stored message's ids and where it landed in the CALLER's update
// log (the sending device gets no push of its own message, so the ACK is its update; PtsCount 1,
// or 0 when the log rows were pruned).
type AckItem struct {
	ClientMsgID string
	Status      chat.ItemStatus
	Code        string
	ServerMsgID string
	ServerID    int64
	TS          int64
	EventSeq    int64
	Pts         int64
	PtsCount    int64
}

// SendBatchResult is what the caller needs for its ACK_BATCH: one AckItem per message.
type SendBatchResult struct {
	ConvID int64
	Items  []AckItem
}

// SendDeps are the collaborators of the SEND_BATCH use case; every field is a port or the Sequencer.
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

// SendBatchService is the SEND_BATCH use case: authorize, route, commit, schedule delivery.
type SendBatchService struct {
	d     SendDeps
	modes *modes
}

// NewSendBatchService builds the use case.
func NewSendBatchService(d SendDeps) *SendBatchService {
	return &SendBatchService{d: d, modes: newModes(d.Modes)}
}

// Execute implements SEND_BATCH → ACK_BATCH. Errors are for the batch as a whole and nothing of
// it was saved: ErrBadRequest (a malformed batch: empty, over chat.MaxBatch, a recall that is not
// alone; final), ErrRetry (a lookup failed, no owner, fenced: resend the SAME batch), or any other
// error (the append's transaction failed; the caller answers retry too). Otherwise every message
// has its own verdict (Ruling R3):
//   - whole batch rejected: not a member (forbidden), plaintext into an E2EE conversation
//     (bad_request), a disabled user or revoked device;
//   - one item rejected: an unusable attachment (attachment_unusable), a reused id (id_reused), a
//     recall the rules refuse (not_allowed); the others still commit.
//
// The checks run in this order, and a later one never runs after an earlier one failed: shape,
// membership, encryption mode, attachments, ownership, append, delivery.
func (s *SendBatchService) Execute(ctx context.Context, cmd SendBatchCommand) (SendBatchResult, error) {
	if cmd.ConvID <= 0 || len(cmd.Items) == 0 || len(cmd.Items) > chat.MaxBatch {
		return SendBatchResult{}, ErrBadRequest
	}
	for _, m := range cmd.Items {
		if m.Kind == recallKind && len(cmd.Items) > 1 {
			return SendBatchResult{}, ErrBadRequest // Ruling R2: a recall travels alone
		}
	}
	items := make([]chat.NewMessage, len(cmd.Items))
	plaintext := false
	for i, m := range cmd.Items {
		m.ConvID, m.SenderUser, m.SenderDevice = cmd.ConvID, cmd.Caller.User, cmd.Caller.Device
		items[i] = m
		plaintext = plaintext || (m.Kind == "" && len(m.Sealed) == 0)
	}

	ok, err := s.d.Members.IsMember(ctx, cmd.ConvID, cmd.Caller.User)
	if err != nil {
		return SendBatchResult{}, ErrRetry
	}
	if !ok {
		return rejectAll(cmd, chat.RejectForbidden), nil
	}

	// An E2EE conversation takes only sealed messages (ZL-M7 A10). One plaintext message there
	// refuses the whole batch (Ruling R3). Recalls carry no content and pass.
	if plaintext {
		on, err := s.modes.isE2EE(ctx, cmd.ConvID)
		if err != nil {
			return SendBatchResult{}, ErrRetry
		}
		if on {
			return rejectAll(cmd, chat.RejectBadRequest), nil
		}
	}

	// Attachments are checked and rewritten HERE, on whichever core received the batch, and again
	// on the owner if we forward. What gets stored is the server's version (ZL-M3). An unusable one
	// rejects only its own message.
	res := SendBatchResult{ConvID: cmd.ConvID, Items: make([]AckItem, len(items))}
	var keep []int // indexes of the messages that go to the append
	for i := range items {
		res.Items[i].ClientMsgID = items[i].ClientMsgID
		if a := items[i].Attachment; a != nil {
			att, err := s.d.Attachments.AttachmentFor(ctx, cmd.Caller.User, *a)
			if errors.Is(err, ErrAttachmentUnusable) {
				res.Items[i].Status, res.Items[i].Code = chat.ItemRejected, chat.RejectAttachmentUnusable
				continue
			}
			if err != nil {
				return SendBatchResult{}, ErrRetry
			}
			items[i].Attachment = &att
		}
		keep = append(keep, i)
	}
	if len(keep) == 0 {
		return res, nil
	}

	p := conversation.PartitionOf(cmd.ConvID)
	epoch, mine := s.d.Owners.Epoch(p)
	if !mine {
		owner, found, err := s.d.Owners.Owner(ctx, p)
		switch {
		case err != nil:
			return SendBatchResult{}, err
		case found && owner.Node != s.d.Node:
			// A forwarded request that lands on a non-owner means ownership moved mid-flight.
			// Forwarding again could ping-pong between cores; give up and let the client retry.
			if cmd.Forwarded {
				return SendBatchResult{}, ErrRetry
			}
			return s.d.Forward.SendBatch(ctx, owner, cmd)
		case found:
			// Redis says we own it but we don't think so: we just lost it. Don't guess.
			return SendBatchResult{}, ErrRetry
		}
		epoch, mine, err = s.d.Owners.TryAcquireWithinShare(ctx, p)
		if err != nil || !mine {
			return SendBatchResult{}, ErrRetry
		}
	}

	batch := make([]chat.NewMessage, len(keep))
	for k, i := range keep {
		batch[k] = items[i]
	}
	stored, err := s.d.Seq.AppendBatch(ctx, epoch, batch)
	switch {
	case errors.Is(err, conversation.ErrFenced):
		seen, perr := s.d.Epochs.PartitionEpoch(ctx, p)
		if perr == nil {
			perr = s.d.Owners.Fenced(ctx, p, epoch, seen)
		}
		slog.Warn("fenced", "partition", p, "epoch", epoch, "pg_epoch", seen, "heal_err", perr)
		return SendBatchResult{}, ErrRetry
	case errors.Is(err, chat.ErrUserDisabled):
		return rejectAll(cmd, chat.RejectUserDisabled), nil
	case errors.Is(err, chat.ErrDeviceRevoked):
		return rejectAll(cmd, chat.RejectDeviceRevoked), nil
	case err != nil:
		return SendBatchResult{}, err
	}

	// Fan out now, dups included: if the first attempt committed but its fan-out never ran (core
	// crashed right after COMMIT), this retry is the only thing that pushes the receivers their
	// updates (repeats are harmless: the CS and the client drop a pts they already have). One
	// call, in batch order, so the pushes leave in pts order.
	var deliver []chat.Message
	for k, i := range keep {
		it := stored[k]
		ack := &res.Items[i]
		ack.Status, ack.Code = it.Status, it.Code
		if it.Status == chat.ItemRejected {
			continue
		}
		own := it.Msg.Pts[cmd.Caller.User]
		ack.ServerMsgID, ack.ServerID, ack.TS, ack.EventSeq = it.Msg.ServerMsgID, it.Msg.ServerID, it.Msg.TS, it.Msg.EventSeq
		ack.Pts, ack.PtsCount = own.Pts, own.PtsCount
		deliver = append(deliver, it.Msg)
	}
	if len(deliver) > 0 {
		s.d.Deliver.Schedule(ctx, deliver...)
	}
	return res, nil
}

// recallKind is NewMessage.Kind for a recall (the wire's proto.KindRecall).
const recallKind = "recall"

// rejectAll answers every message of the batch rejected with code.
func rejectAll(cmd SendBatchCommand, code string) SendBatchResult {
	res := SendBatchResult{ConvID: cmd.ConvID, Items: make([]AckItem, len(cmd.Items))}
	for i, m := range cmd.Items {
		res.Items[i] = AckItem{ClientMsgID: m.ClientMsgID, Status: chat.ItemRejected, Code: code}
	}
	return res
}
