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

// DifferenceDeps are the collaborators of getDifference and history.
type DifferenceDeps struct {
	Log     UpdateLog
	History HistoryReader
	Members Membership
	Inbox   InboxReader      // the live receipt cursors (Redis)
	Stored  ReceiptSnapshots // optional: the durable cursors, when Redis has none

	// PageUpdates and PageBytes cap a page; 0 means DifferencePageUpdates / DifferencePageBytes.
	// SizeOf measures one update the way the adapter will encode it; nil skips the byte cap.
	PageUpdates int
	PageBytes   int
	SizeOf      func(chat.Update) int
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
	return &DifferenceService{d: d}
}

// Difference returns the caller's updates after pts: one page, or the too-far snapshot. Pts in
// the answer is the last update's pts (where the next call starts), or the current pts when
// there is nothing newer. The page also carries the other members' current receipts in the
// conversations it touches (F2a/G12). A negative pts is ErrBadRequest; a read failure ErrRetry.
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
	ups, cut := s.cutByBytes(page.Updates)
	out := chat.Difference{Updates: ups, Pts: page.Pts, More: page.More || cut}
	if len(ups) > 0 {
		out.Pts = ups[len(ups)-1].Pts
	}
	convs := make([]int64, 0, len(ups))
	for _, u := range ups {
		convs = append(convs, u.ConvID)
	}
	slices.Sort(convs)
	for _, c := range slices.Compact(convs) {
		// A conversation the caller has left (a member_remove touches it) gets no receipts: they
		// lost access, like SYNC. A failed check costs that conversation's receipts only.
		if ok, err := s.d.Members.IsMember(ctx, c, caller.User); err != nil || !ok {
			continue
		}
		out.Receipts = append(out.Receipts, s.receipts(ctx, caller, c)...)
	}
	return out, nil
}

// cutByBytes keeps the longest prefix of ups within PageBytes. The first update always goes,
// whatever its size: an empty page would make the client ask for the same pts forever.
func (s *DifferenceService) cutByBytes(ups []chat.Update) ([]chat.Update, bool) {
	if s.d.SizeOf == nil {
		return ups, false
	}
	used := 0
	for i, u := range ups {
		used += s.d.SizeOf(u)
		if used > s.d.PageBytes && i > 0 {
			return ups[:i], true
		}
		if used > s.d.PageBytes {
			return ups[:1], len(ups) > 1
		}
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
		out.Receipts = s.receipts(ctx, caller, conv)
	}
	return out, nil
}

// receipts is the other members' current cursors in conv, best-effort: a failed read costs the
// snapshot, never the page (the live RECEIPT pushes and the next page repair it).
func (s *DifferenceService) receipts(ctx context.Context, caller identity.Caller, conv int64) []chat.ReceiptState {
	rc, err := receiptSnapshot(ctx, s.d.Inbox, s.d.Stored, caller, conv)
	if err != nil {
		slog.Warn("difference: receipt snapshot failed", "conv", conv, "err", err)
		return nil
	}
	return rc
}

// receiptSnapshot is the other members' cursors in conv without the caller's own: Redis first,
// and the durable Postgres copy when Redis answers with nothing (flushed or replaced). Shared by
// SYNC and getDifference/history.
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
