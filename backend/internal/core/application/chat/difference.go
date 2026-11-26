package chat

import (
	"context"
	"log/slog"
	"slices"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/identity"
)

// getDifference and history (v1, spec §6.1, §10 F5/F6/F8, §11 D2). A client catches up over HTTP:
// GET /difference?pts= returns its update log after pts, page by page, and GET /history returns
// one conversation's messages 50 at a time, newest first. Both read Postgres only, so any core
// serves them.
const (
	// DifferencePageUpdates and DifferencePageBytes bound one getDifference page (F5): 1000
	// updates or 512 KB encoded, whichever comes first.
	DifferencePageUpdates = 1000
	DifferencePageBytes   = 512 << 10

	// HistoryPageSize is the largest (and default) history page, as the v1 diagram says.
	HistoryPageSize = 50

	// UpdateRetention is how long an update stays in the log (spec §8.4). A client further behind
	// than what was pruned gets the too-far snapshot instead (F6).
	UpdateRetention = 7 * 24 * time.Hour
	// UpdatePruneEvery is how often the prune job runs.
	UpdatePruneEvery = time.Hour
)

// UpdateLog reads a user's update log. Difference answers either TooFar (pts 0, or pts below
// what retention pruned) or at most limit updates after pts, with More when the log has more;
// the log and the too-far snapshot are read in one REPEATABLE READ transaction (F6).
type UpdateLog interface {
	Difference(ctx context.Context, user string, pts int64, limit int) (chat.DifferencePage, error)
}

// HistoryReader reads up to limit messages of conv with server_id < before (the newest when
// before is 0), oldest first, with their reactions.
type HistoryReader interface {
	History(ctx context.Context, conv, before int64, limit int) ([]chat.Message, error)
}

// ActiveConvs answers, in one read, which of convs user is an active member of.
type ActiveConvs interface {
	ActiveIn(ctx context.Context, user string, convs []int64) (map[int64]bool, error)
}

// ReceiptBatch reads the receipt cursors of several conversations in one round trip, keyed by
// conversation (absent: none). Redis (live) and Postgres (durable copy) both satisfy it.
type ReceiptBatch interface {
	ReceiptsMany(ctx context.Context, convs []int64) (map[int64][]chat.ReceiptState, error)
}

// DifferenceEnvelopeBytes is what a getDifference answer costs besides its updates and receipts
// ({"updates":[],"pts":…,"more":…,"too_far":…,"receipts":[]}); the byte budget starts with it, so
// a page that fits is an encoded answer that fits.
const DifferenceEnvelopeBytes = 128

// DifferenceDeps are the collaborators of getDifference and history.
type DifferenceDeps struct {
	Log     UpdateLog
	History HistoryReader
	Members Membership   // history's membership check
	Convs   ActiveConvs  // getDifference's batched membership check of the touched conversations
	Live    ReceiptBatch // the live receipt cursors (Redis)
	Stored  ReceiptBatch // optional: the durable cursors, for conversations Redis has none of

	// PageUpdates and PageBytes cap a page; 0 means DifferencePageUpdates / DifferencePageBytes.
	// SizeOf and ReceiptSizeOf measure one update / receipt the way the adapter will encode it;
	// a nil SizeOf skips the byte cap.
	PageUpdates   int
	PageBytes     int
	SizeOf        func(chat.Update) int
	ReceiptSizeOf func(chat.ReceiptState) int
}

// DifferenceService serves getDifference and history.
type DifferenceService struct{ d DifferenceDeps }

// NewDifferenceService builds the use cases.
func NewDifferenceService(d DifferenceDeps) *DifferenceService {
	if d.PageUpdates <= 0 {
		d.PageUpdates = DifferencePageUpdates
	}
	if d.PageBytes <= 0 {
		d.PageBytes = DifferencePageBytes
	}
	if d.ReceiptSizeOf == nil {
		d.ReceiptSizeOf = func(chat.ReceiptState) int { return 0 }
	}
	return &DifferenceService{d: d}
}

// Difference returns the caller's updates after pts: one page, or the too-far snapshot. Pts in
// the answer is the last update's pts (where the next call starts), or the current pts when
// there is nothing newer. The page also carries the other members' current receipts in the
// conversations it touches (F2a/G12), and those receipts count toward the page's byte budget.
// A negative pts is ErrBadRequest; a log read failure ErrRetry.
func (s *DifferenceService) Difference(ctx context.Context, caller identity.Caller, pts int64) (chat.Difference, error) {
	if pts < 0 {
		return chat.Difference{}, ErrBadRequest
	}
	page, err := s.d.Log.Difference(ctx, caller.User, pts, s.d.PageUpdates)
	if err != nil {
		slog.Warn("difference: log read failed", "user", caller.User, "err", err)
		return chat.Difference{}, ErrRetry
	}
	if page.TooFar != nil {
		return chat.Difference{Pts: page.TooFar.Pts, TooFar: page.TooFar}, nil
	}
	// Receipts of every conversation the fetched rows touch, read in one batch before the cut,
	// because they take part in it.
	rcpts := s.receiptsOf(ctx, caller, touched(page.Updates), true)
	ups, cut := s.cutByBytes(page.Updates, rcpts)
	out := chat.Difference{Updates: ups, Pts: page.Pts, More: page.More || cut}
	if len(ups) > 0 {
		out.Pts = ups[len(ups)-1].Pts
	}
	for _, c := range touched(ups) {
		out.Receipts = append(out.Receipts, rcpts[c]...)
	}
	return out, nil
}

// touched lists the conversations ups touch, sorted, once each.
func touched(ups []chat.Update) []int64 {
	convs := make([]int64, 0, len(ups))
	for _, u := range ups {
		convs = append(convs, u.ConvID)
	}
	slices.Sort(convs)
	return slices.Compact(convs)
}

// cutByBytes keeps the longest prefix of ups whose encoded answer fits PageBytes: the envelope,
// each update, and the receipts of each conversation the first time an update touches it. Equal
// to the budget still fits. The first update always goes, whatever its size: an empty page would
// make the client ask for the same pts forever.
func (s *DifferenceService) cutByBytes(ups []chat.Update, rcpts map[int64][]chat.ReceiptState) ([]chat.Update, bool) {
	if s.d.SizeOf == nil {
		return ups, false
	}
	used := DifferenceEnvelopeBytes
	seen := map[int64]bool{}
	for i, u := range ups {
		add := s.d.SizeOf(u)
		if !seen[u.ConvID] {
			for _, r := range rcpts[u.ConvID] {
				add += s.d.ReceiptSizeOf(r)
			}
		}
		if used+add > s.d.PageBytes && i > 0 {
			return ups[:i], true
		}
		used += add
		seen[u.ConvID] = true
	}
	return ups, false
}

// History returns one page of conv's messages, oldest first: the newest limit when before is 0,
// else the limit just below before. Limit 0 means HistoryPageSize, more is cut to it, below 0 is
// ErrBadRequest. The first page (before 0) carries the other members' receipts. History only
// reads; it moves no cursor (G7).
func (s *DifferenceService) History(ctx context.Context, caller identity.Caller, conv, before int64, limit int) (chat.History, error) {
	if conv <= 0 || before < 0 || limit < 0 {
		return chat.History{}, ErrBadRequest
	}
	if limit == 0 || limit > HistoryPageSize {
		limit = HistoryPageSize
	}
	if err := authorize(ctx, s.d.Members, conv, caller.User); err != nil {
		return chat.History{}, err
	}
	msgs, err := s.d.History.History(ctx, conv, before, limit)
	if err != nil {
		slog.Warn("history: read failed", "conv", conv, "err", err)
		return chat.History{}, ErrRetry
	}
	out := chat.History{ConvID: conv, Messages: msgs}
	if before == 0 {
		out.Receipts = s.receiptsOf(ctx, caller, []int64{conv}, false)[conv]
	}
	return out, nil
}

// receiptsOf is the other members' current cursors in convs, keyed by conversation, without the
// caller's own, in at most three batched reads: membership (when checkMembers; a conversation the
// caller has left, which a member_remove touches, gets none, like SYNC), Redis, and Postgres for
// the conversations Redis knows nothing of (flushed or replaced). Best-effort: a failed read costs
// receipts, never the page; the live RECEIPT pushes and the next page repair them.
func (s *DifferenceService) receiptsOf(ctx context.Context, caller identity.Caller, convs []int64, checkMembers bool) map[int64][]chat.ReceiptState {
	if len(convs) == 0 {
		return nil
	}
	if checkMembers {
		active, err := s.d.Convs.ActiveIn(ctx, caller.User, convs)
		if err != nil {
			slog.Warn("difference: membership read failed; page goes without receipts", "err", err)
			return nil
		}
		convs = slices.DeleteFunc(slices.Clone(convs), func(c int64) bool { return !active[c] })
	}
	live, err := s.d.Live.ReceiptsMany(ctx, convs)
	if err != nil {
		slog.Warn("difference: receipt read failed; page goes without receipts", "err", err)
		return nil
	}
	var missing []int64
	for _, c := range convs {
		if len(live[c]) == 0 {
			missing = append(missing, c)
		}
	}
	if len(missing) > 0 && s.d.Stored != nil {
		if pg, err := s.d.Stored.ReceiptsMany(ctx, missing); err == nil {
			for c, rc := range pg {
				live[c] = rc
			}
		}
	}
	for c, rc := range live {
		live[c] = slices.DeleteFunc(rc, func(r chat.ReceiptState) bool { return r.User == caller.User })
	}
	return live
}

// receiptSnapshot is the other members' cursors in conv without the caller's own: Redis first,
// and the durable Postgres copy when Redis answers with nothing (flushed or replaced): SYNC's
// receipt snapshot (getDifference and history use the batched receiptsOf).
func receiptSnapshot(ctx context.Context, inbox InboxReader, stored ReceiptSnapshots, caller identity.Caller, conv int64) ([]chat.ReceiptState, error) {
	rcpts, err := inbox.Receipts(ctx, conv)
	if err != nil {
		return nil, err
	}
	if len(rcpts) == 0 && stored != nil {
		// A failure there costs the snapshot, like a Redis error does.
		if pg, perr := stored.Receipts(ctx, conv); perr == nil {
			rcpts = pg
		}
	}
	return slices.DeleteFunc(rcpts, func(rc chat.ReceiptState) bool { return rc.User == caller.User }), nil
}

// UpdateLogPruner is the part of the update log the prune job needs: delete every user's
// updates up to the highest pts written before `before`, and record that pts as pruned_upto
// (F6: by pts, so the log never has a hole).
type UpdateLogPruner interface {
	PruneUpdates(ctx context.Context, before time.Time) (int64, error)
}

// UpdatePruner is the update-log retention job (spec §8.4, §10 F6). Every core runs one; two at
// once only delete the same prefix twice, which is harmless.
type UpdatePruner struct {
	log UpdateLogPruner
	now func() time.Time
}

// NewUpdatePruner builds the job with the 7-day retention.
func NewUpdatePruner(log UpdateLogPruner, now func() time.Time) *UpdatePruner {
	return &UpdatePruner{log: log, now: now}
}

// Run prunes once at start, then every UpdatePruneEvery, until ctx ends.
func (p *UpdatePruner) Run(ctx context.Context) {
	t := time.NewTicker(UpdatePruneEvery)
	defer t.Stop()
	for {
		n, err := p.PruneOnce(ctx)
		if err != nil && ctx.Err() == nil {
			slog.Warn("update prune failed", "pruned", n, "err", err)
		} else if n > 0 {
			slog.Info("updates pruned", "count", n, "retention", UpdateRetention)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// PruneOnce prunes what is older than the retention and returns how many rows went.
func (p *UpdatePruner) PruneOnce(ctx context.Context) (int64, error) {
	return p.log.PruneUpdates(ctx, p.now().Add(-UpdateRetention))
}
