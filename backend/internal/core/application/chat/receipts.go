package chat

import (
	"context"
	"log/slog"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/identity"
)

// ReceiptDeps are the collaborators of the receipt use cases.
type ReceiptDeps struct {
	Members   Membership
	LastIDs   LastIDReader
	Cursors   Cursors
	Senders   Senders
	Persist   CursorSink // optional (ZL-M9 RC-15): nil keeps receipts in Redis only
	Publisher ReceiptPublisher
	Runner    ReceiptRunner
	Metrics   ReceiptMetrics
}

// ReceiptService moves the read and delivered cursors and tells the senders (ZL-M4).
type ReceiptService struct {
	d       ReceiptDeps
	senders *senderCache // "who sent (lo, hi]", loaded once per range for every reader
}

// NewReceiptService builds the use cases.
func NewReceiptService(d ReceiptDeps) *ReceiptService {
	return &ReceiptService{d: d, senders: newSenderCache(d.Metrics.SenderLoad)}
}

// cursorRequest authorizes the caller and clamps up_to_id to the newest real server_id: the cursors only
// move forward, so one bogus huge value (bug or malice) would pin them forever.
func (s *ReceiptService) cursorRequest(ctx context.Context, caller identity.Caller, conv, upTo int64) (int64, error) {
	if err := authorize(ctx, s.d.Members, conv, caller.User); err != nil {
		return 0, err
	}
	last, err := s.d.LastIDs.LastServerID(ctx, conv)
	if err != nil {
		return 0, ErrRetry
	}
	return min(upTo, last), nil
}

// Read moves the user's read cursor (READ): the badge cursor (sharded by user) and the receipt
// cursors (sharded by conv). Both are max-merges, so no partition owner is needed.
func (s *ReceiptService) Read(ctx context.Context, caller identity.Caller, conv, upTo int64) error {
	upTo, err := s.cursorRequest(ctx, caller, conv, upTo)
	if err != nil {
		return err
	}
	if err := s.d.Cursors.MarkRead(ctx, caller.User, conv, upTo); err != nil {
		return ErrRetry
	}
	return s.moveReceipts(ctx, caller.User, conv, upTo, upTo)
}

// Delivered moves the user's delivered cursor (DELIVERED, ZL-M4).
func (s *ReceiptService) Delivered(ctx context.Context, caller identity.Caller, conv, upTo int64) error {
	upTo, err := s.cursorRequest(ctx, caller, conv, upTo)
	if err != nil {
		return err
	}
	return s.moveReceipts(ctx, caller.User, conv, upTo, 0)
}

// moveReceipts stores the cursors before returning (so success means "stored") and, if they
// moved, tells the senders of the newly covered messages in the background (decision 18).
func (s *ReceiptService) moveReceipts(ctx context.Context, user string, conv, delivered, read int64) error {
	mv, err := s.d.Cursors.MoveReceipts(ctx, user, conv, delivered, read)
	if err != nil {
		return ErrRetry
	}
	// Redis is what answers the live receipts; the flusher copies the cursors to Postgres a
	// moment later, so a Redis flush costs at most one tick of receipts.
	if s.d.Persist != nil {
		s.d.Persist.Mark(chat.ReceiptState{ConvID: conv, User: user, DeliveredID: mv.DeliveredTo, ReadID: mv.ReadTo})
	}
	if mv.Moved() {
		s.notifyReceipt(user, conv, mv)
	}
	return nil
}

// notifyReceipt publishes a RECEIPT to the senders of messages in the moved range only, never
// to every member: in a 1,000-member group that is the difference between O(n) and O(n²)
// frames per round of reads (decision 16). Best-effort, on a detached context like fan-out.
//
// A full receipt bulkhead drops the notification (counted as receipts_shed): receipts are
// best-effort by design, the next cursor move covers the same messages, and the SYNC snapshot
// repairs a missed one. They have their own bulkhead so shedding them never touches messages.
func (s *ReceiptService) notifyReceipt(user string, conv int64, mv CursorMove) {
	started := s.d.Runner.Run(func(ctx context.Context) {
		lo, hi := mv.Range()
		senders, err := s.senders.get(ctx, conv, lo, hi, user, s.d.Senders.SendersIn)
		if err != nil || len(senders) == 0 {
			if err != nil {
				slog.Warn("receipt: sender lookup failed; the SYNC snapshot will repair it", "conv", conv, "err", err)
			}
			return
		}
		rc := chat.ReceiptState{ConvID: conv, User: user, DeliveredID: mv.DeliveredTo, ReadID: mv.ReadTo}
		if err := s.d.Publisher.DeliverReceipt(ctx, rc, senders); err != nil {
			slog.Warn("receipt: publish incomplete; the SYNC snapshot will repair it", "conv", conv, "err", err)
		}
	})
	if !started {
		s.d.Metrics.Shed()
	}
}

// authorize is the membership check every cursor request starts with.
func authorize(ctx context.Context, m Membership, conv int64, user string) error {
	ok, err := m.IsMember(ctx, conv, user)
	if err != nil {
		return ErrRetry
	}
	if !ok {
		return ErrForbidden
	}
	return nil
}
