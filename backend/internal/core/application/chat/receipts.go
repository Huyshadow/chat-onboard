package chat

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/identity"
)

// ReceiptDeps are the collaborators of the receipt use cases.
type ReceiptDeps struct {
	Members   Membership
	Seqs      SeqReader
	Cursors   Cursors
	Senders   Senders
	Persist   CursorSink // optional (ZL-M9 RC-15): nil keeps receipts in Redis only
	Publisher ReceiptPublisher
	Runner    ReceiptRunner
	Metrics   ReceiptMetrics
	Reads     ReadLog          // my READ in my own log (v1/3)
	Pusher    UpdatePusher     // pushes that read update to my other devices
	Now       func() time.Time // read_at; nil = time.Now
}

// ReceiptService moves the read and delivered cursors and tells the senders (ZL-M4).
type ReceiptService struct {
	d       ReceiptDeps
	senders *senderCache // "who sent (lo, hi]", loaded once per range for every reader
}

// NewReceiptService builds the use cases.
func NewReceiptService(d ReceiptDeps) *ReceiptService {
	if d.Now == nil {
		d.Now = time.Now
	}
	return &ReceiptService{d: d, senders: newSenderCache(d.Metrics.SenderLoad)}
}

// cursorRequest authorizes the caller and clamps up_to to the last server_id: the cursors only
// move forward, so one bogus huge value (bug or malice) would pin them forever.
func (s *ReceiptService) cursorRequest(ctx context.Context, caller identity.Caller, conv, upTo int64) (int64, error) {
	if err := authorize(ctx, s.d.Members, conv, caller.User); err != nil {
		return 0, err
	}
	last, err := s.d.Seqs.MaxSeq(ctx, conv)
	if err != nil {
		return 0, ErrRetry
	}
	return min(upTo, last), nil
}

// ReadResult answers my READ (READ_ACK, v1/3): where its `read` update landed in my log (0 / 0
// when nothing moved) and the READ's up_to after the clamp.
type ReadResult struct{ Pts, PtsCount, UpTo int64 }

// Read moves my read cursor (READ, v1/3, spec §6.4). It is clamped to the last server_id, then
// written to Postgres in one tx with a `read` update in MY log (Ruling R3; ErrRetry if that
// fails, and nothing else moves). The update is pushed to my other devices, not this one (it
// gets the pts in READ_ACK). Then, as before: the Redis badge cursor and the live receipt
// cursors, and a RECEIPT to the senders of the covered range (best-effort, F2a).
func (s *ReceiptService) Read(ctx context.Context, caller identity.Caller, conv, upTo int64) (ReadResult, error) {
	upTo, err := s.cursorRequest(ctx, caller, conv, upTo)
	if err != nil {
		return ReadResult{}, err
	}
	at := s.d.Now()
	moved, pts, err := s.d.Reads.AppendRead(ctx, caller.User, conv, upTo, at)
	if err != nil {
		return ReadResult{}, ErrRetry
	}
	res := ReadResult{UpTo: upTo}
	var push func(context.Context)
	if moved {
		res.Pts, res.PtsCount = pts.Pts, pts.PtsCount
		u := chat.Update{Pts: pts.Pts, PtsCount: pts.PtsCount, Kind: chat.UpdateRead, ConvID: conv,
			ServerID: upTo, Read: &chat.ReadInfo{UpTo: upTo, ReadAt: at.UnixMilli()}}
		push = func(ctx context.Context) { s.pushRead(ctx, caller, u) }
	}
	if err := s.d.Cursors.MarkRead(ctx, caller.User, conv, upTo); err != nil {
		return ReadResult{}, ErrRetry
	}
	return res, s.moveReceipts(ctx, caller.User, conv, upTo, upTo, at.UnixMilli(), push)
}

// pushRead sends my read update to my other devices (best-effort: the update is in my log, so a
// device that misses it gets it from getDifference).
func (s *ReceiptService) pushRead(ctx context.Context, caller identity.Caller, u chat.Update) {
	if s.d.Pusher == nil {
		return
	}
	if err := s.d.Pusher.PushUpdate(ctx, caller.User, caller.Device, u); err != nil {
		slog.Warn("read: push to my other devices incomplete; getDifference repairs it", "conv", u.ConvID, "err", err)
	}
}

// DeliveredItem is one chat of a DELIVERED: this device has the chat up to UpTo.
type DeliveredItem struct{ ConvID, UpTo int64 }

// Delivered moves the user's delivered cursor in one chat (DELIVERED, ZL-M4).
func (s *ReceiptService) Delivered(ctx context.Context, caller identity.Caller, conv, upTo int64) error {
	upTo, err := s.cursorRequest(ctx, caller, conv, upTo)
	if err != nil {
		return err
	}
	return s.moveReceipts(ctx, caller.User, conv, upTo, 0, 0, nil)
}

// DeliveredMany is one DELIVERED for every chat with something owed (v1/3, "DELIVERED for all
// chats in 1 call"): 1..MaxDeliveredItems items (else ErrBadRequest, nothing moves). Each item is
// clamped and max-merged in Redis like Delivered (the flusher copies it to Postgres; no log row,
// F2a). A chat the caller is not a member of is skipped, so one stale chat can't fail the rest
// (ErrForbidden only when every chat was refused); any other failure is ErrRetry after the
// remaining items were tried (resending is harmless: every item is a max-merge).
func (s *ReceiptService) DeliveredMany(ctx context.Context, caller identity.Caller, items []DeliveredItem) error {
	if len(items) == 0 || len(items) > MaxDeliveredItems {
		return ErrBadRequest
	}
	var failed error
	forbidden := 0
	for _, it := range items {
		switch err := s.Delivered(ctx, caller, it.ConvID, it.UpTo); {
		case errors.Is(err, ErrForbidden):
			forbidden++
		case err != nil:
			failed = ErrRetry
		}
	}
	if failed == nil && forbidden == len(items) {
		return ErrForbidden
	}
	return failed
}

// MaxDeliveredItems is the most chats one DELIVERED may carry (Zalo MAX_CHUNK_WS).
const MaxDeliveredItems = 50

// moveReceipts stores the cursors before returning (so success means "stored") and, if they
// moved, tells the senders of the newly covered messages in the background (decision 18). push,
// when set (my READ moved: v1/3), runs first in the same background job, so one READ takes one
// receipt-bulkhead slot and a full bulkhead sheds both together.
func (s *ReceiptService) moveReceipts(ctx context.Context, user string, conv, delivered, read, readAt int64, push func(context.Context)) error {
	mv, err := s.d.Cursors.MoveReceipts(ctx, user, conv, delivered, read, readAt)
	if err != nil {
		return ErrRetry
	}
	// Redis is what answers the live receipts; the flusher copies the cursors to Postgres a
	// moment later, so a Redis flush costs at most one tick of receipts.
	if s.d.Persist != nil {
		s.d.Persist.Mark(chat.ReceiptState{ConvID: conv, User: user, DeliveredID: mv.DeliveredTo, ReadID: mv.ReadTo, ReadAt: mv.ReadAt})
	}
	if mv.Moved() || push != nil {
		s.notifyReceipt(user, conv, mv, push)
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
func (s *ReceiptService) notifyReceipt(user string, conv int64, mv CursorMove, push func(context.Context)) {
	started := s.d.Runner.Run(func(ctx context.Context) {
		if push != nil {
			push(ctx)
		}
		if !mv.Moved() {
			return
		}
		lo, hi := mv.Range()
		senders, err := s.senders.get(ctx, conv, lo, hi, user, s.d.Senders.SendersIn)
		if err != nil || len(senders) == 0 {
			if err != nil {
				slog.Warn("receipt: sender lookup failed; the SYNC snapshot will repair it", "conv", conv, "err", err)
			}
			return
		}
		rc := chat.ReceiptState{ConvID: conv, User: user, DeliveredID: mv.DeliveredTo, ReadID: mv.ReadTo, ReadAt: mv.ReadAt}
		if err := s.d.Publisher.DeliverReceipt(ctx, rc, senders); err != nil {
			slog.Warn("receipt: publish incomplete; the SYNC snapshot will repair it", "conv", conv, "err", err)
		}
	})
	if !started {
		s.d.Metrics.Shed()
	}
}
