package chat_test

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/identity"
)

// fakeLog is an UpdateLog over a fixed list of updates (pts 1..n, conv taken from each update).
type fakeLog struct {
	updates []chat.Update
	tooFar  *chat.TooFar
	limits  []int
}

func (f *fakeLog) Difference(_ context.Context, _ string, pts int64, limit int) (chat.DifferencePage, error) {
	f.limits = append(f.limits, limit)
	cur := int64(len(f.updates))
	if f.tooFar != nil {
		return chat.DifferencePage{Pts: cur, TooFar: f.tooFar}, nil
	}
	var out []chat.Update
	for _, u := range f.updates {
		if u.Pts > pts && len(out) < limit {
			out = append(out, u)
		}
	}
	more := len(out) > 0 && out[len(out)-1].Pts < cur
	return chat.DifferencePage{Pts: cur, Updates: out, More: more}, nil
}

func updatesIn(n int, conv func(i int) int64) []chat.Update {
	out := make([]chat.Update, n)
	for i := range out {
		out[i] = chat.Update{Pts: int64(i + 1), PtsCount: 1, Kind: "message", ConvID: conv(i)}
	}
	return out
}

// TestDifferenceCutsByBytes (F5): a page stops at PageBytes as measured by SizeOf, even under the
// update cap, and says More; the next call picks up right after the last update sent. A single
// update bigger than the budget still goes alone, or the client would ask for the same pts forever.
func TestDifferenceCutsByBytes(t *testing.T) {
	log := &fakeLog{updates: updatesIn(10, func(int) int64 { return 1 })}
	svc := appchat.NewDifferenceService(appchat.DifferenceDeps{Log: log, Members: allMembers(true), Convs: memberOf(nil).all(), Live: liveBy{},
		PageUpdates: 1000, PageBytes: appchat.DifferenceEnvelopeBytes + 350, SizeOf: func(chat.Update) int { return 100 }})
	got, err := svc.Difference(context.Background(), identity.Caller{User: "bob"}, 1)
	if err != nil || len(got.Updates) != 3 || !got.More || got.Pts != 4 {
		t.Fatalf("page = %d updates, more %v, pts %d (err %v); want 3 (pts 2..4), more, pts 4", len(got.Updates), got.More, got.Pts, err)
	}
	if log.limits[0] != 1000 {
		t.Fatalf("asked the log for %d, want the update cap 1000", log.limits[0])
	}
	got, _ = svc.Difference(context.Background(), identity.Caller{User: "bob"}, 7)
	if len(got.Updates) != 3 || got.More || got.Pts != 10 {
		t.Fatalf("last page = %d updates, more %v, pts %d; want 3, no more, pts 10", len(got.Updates), got.More, got.Pts)
	}
	huge := appchat.NewDifferenceService(appchat.DifferenceDeps{Log: log, Members: allMembers(true), Convs: memberOf(nil).all(), Live: liveBy{},
		PageUpdates: 1000, PageBytes: 50, SizeOf: func(chat.Update) int { return 100 }})
	if got, _ := huge.Difference(context.Background(), identity.Caller{User: "bob"}, 0+1); len(got.Updates) != 1 || !got.More {
		t.Fatalf("over-budget update: %d updates, more %v; want it alone, more", len(got.Updates), got.More)
	}
}

// TestDifferenceDefaults: the caps the core runs with are 1000 updates or 512 KB (F5).
func TestDifferenceDefaults(t *testing.T) {
	if appchat.DifferencePageUpdates != 1000 || appchat.DifferencePageBytes != 512<<10 {
		t.Fatalf("caps = %d updates / %d bytes, want 1000 / 512 KB", appchat.DifferencePageUpdates, appchat.DifferencePageBytes)
	}
	log := &fakeLog{updates: updatesIn(2, func(int) int64 { return 1 })}
	svc := appchat.NewDifferenceService(appchat.DifferenceDeps{Log: log, Members: allMembers(true), Convs: memberOf(nil).all(), Live: liveBy{}})
	if _, err := svc.Difference(context.Background(), identity.Caller{User: "bob"}, 1); err != nil || log.limits[0] != 1000 {
		t.Fatalf("zero PageUpdates asked the log for %v (err %v), want the default 1000", log.limits, err)
	}
}

// liveBy is a ReceiptBatch whose receipts depend on the conversation.
type liveBy map[int64][]chat.ReceiptState

func (l liveBy) ReceiptsMany(_ context.Context, convs []int64) (map[int64][]chat.ReceiptState, error) {
	out := map[int64][]chat.ReceiptState{}
	for _, c := range convs {
		if rc := l[c]; len(rc) > 0 {
			out[c] = append([]chat.ReceiptState(nil), rc...)
		}
	}
	return out, nil
}

// memberOf is a Membership and ActiveConvs over a fixed set (nil with all: every conversation).
type memberOf map[int64]bool

type everyConv struct{}

func (memberOf) all() everyConv { return everyConv{} }
func (everyConv) ActiveIn(_ context.Context, _ string, convs []int64) (map[int64]bool, error) {
	out := map[int64]bool{}
	for _, c := range convs {
		out[c] = true
	}
	return out, nil
}

func (m memberOf) IsMember(_ context.Context, conv int64, _ string) (bool, error) {
	return m[conv], nil
}
func (m memberOf) ActiveIn(_ context.Context, _ string, convs []int64) (map[int64]bool, error) {
	out := map[int64]bool{}
	for _, c := range convs {
		out[c] = m[c]
	}
	return out, nil
}

// TestDifferenceReceiptsOfTouchedConvs (F2a/G12): a page carries the others' current cursors of
// the conversations it touches, never the caller's own, and none of a conversation the caller has
// left (a member_remove can touch one).
func TestDifferenceReceiptsOfTouchedConvs(t *testing.T) {
	log := &fakeLog{updates: updatesIn(4, func(i int) int64 { return []int64{1, 2, 1, 3}[i] })}
	in := liveBy{
		1: {{ConvID: 1, User: "alice", ReadSeq: 5}, {ConvID: 1, User: "bob", ReadSeq: 9}},
		2: {{ConvID: 2, User: "carol", ReadSeq: 1}},
		3: {{ConvID: 3, User: "dave", ReadSeq: 1}},
		4: {{ConvID: 4, User: "erin", ReadSeq: 1}},
	}
	svc := appchat.NewDifferenceService(appchat.DifferenceDeps{Log: log, Convs: memberOf{1: true, 2: true, 4: true}, Live: in})
	got, err := svc.Difference(context.Background(), identity.Caller{User: "bob"}, 1)
	if err != nil {
		t.Fatal(err)
	}
	want := []chat.ReceiptState{{ConvID: 1, User: "alice", ReadSeq: 5}, {ConvID: 2, User: "carol", ReadSeq: 1}}
	if len(got.Receipts) != len(want) {
		t.Fatalf("receipts = %+v, want %+v", got.Receipts, want)
	}
	for i := range want {
		if got.Receipts[i] != want[i] {
			t.Fatalf("receipts = %+v, want %+v", got.Receipts, want)
		}
	}
}

// TestDifferenceTooFarPassesThrough: a too-far answer carries the snapshot and its pts, no updates.
func TestDifferenceTooFarPassesThrough(t *testing.T) {
	tf := &chat.TooFar{Pts: 3, Convs: []chat.ConvHead{{ConvID: 1, LastServerID: 7, ReadID: 2}}}
	log := &fakeLog{updates: updatesIn(3, func(int) int64 { return 1 }), tooFar: tf}
	svc := appchat.NewDifferenceService(appchat.DifferenceDeps{Log: log, Members: allMembers(true), Convs: memberOf(nil).all(), Live: liveBy{}})
	got, err := svc.Difference(context.Background(), identity.Caller{User: "bob"}, 0)
	if err != nil || got.TooFar != tf || got.Pts != 3 || len(got.Updates) != 0 || got.More {
		t.Fatalf("got %+v (err %v), want the snapshot at pts 3", got, err)
	}
}

// TestDifferenceRefusesNegativePts: pts below 0 can never be a client's position.
func TestDifferenceRefusesNegativePts(t *testing.T) {
	svc := appchat.NewDifferenceService(appchat.DifferenceDeps{Log: &fakeLog{}, Members: allMembers(true), Convs: memberOf(nil).all(), Live: liveBy{}})
	if _, err := svc.Difference(context.Background(), identity.Caller{User: "bob"}, -1); !errors.Is(err, appchat.ErrBadRequest) {
		t.Fatalf("err = %v, want ErrBadRequest", err)
	}
}

// TestDifferenceByteBoundary (F5): an answer of exactly PageBytes (envelope + updates) fits:
// More stays false.
func TestDifferenceByteBoundary(t *testing.T) {
	log := &fakeLog{updates: updatesIn(10, func(int) int64 { return 1 })}
	svc := appchat.NewDifferenceService(appchat.DifferenceDeps{Log: log, Convs: memberOf(nil).all(), Live: liveBy{},
		PageBytes: appchat.DifferenceEnvelopeBytes + 300, SizeOf: func(chat.Update) int { return 100 }})
	got, err := svc.Difference(context.Background(), identity.Caller{User: "bob"}, 7)
	if err != nil || len(got.Updates) != 3 || got.More || got.Pts != 10 {
		t.Fatalf("exact fit = %d updates, more %v, pts %d (err %v); want 3, no more, pts 10", len(got.Updates), got.More, got.Pts, err)
	}
}

// TestDifferenceReceiptsCountTowardBudget (review ruling): the receipts of a conversation count
// the first time an update touches it. Conv 2's receipts don't fit after two conv-1 updates, so
// the page stops before conv 2 (More) and carries no conv-2 receipts; the next page starts at
// conv 2's update, which goes alone (the first update always goes) with its receipts.
func TestDifferenceReceiptsCountTowardBudget(t *testing.T) {
	log := &fakeLog{updates: updatesIn(4, func(i int) int64 { return []int64{1, 1, 1, 2}[i] })}
	big := make([]chat.ReceiptState, 10)
	for i := range big {
		big[i] = chat.ReceiptState{ConvID: 2, User: fmt.Sprint("u", i), ReadSeq: 1}
	}
	live := liveBy{1: {{ConvID: 1, User: "alice", ReadSeq: 1}}, 2: big}
	svc := appchat.NewDifferenceService(appchat.DifferenceDeps{Log: log, Convs: memberOf(nil).all(), Live: live,
		PageBytes: appchat.DifferenceEnvelopeBytes + 500, SizeOf: func(chat.Update) int { return 100 },
		ReceiptSizeOf: func(chat.ReceiptState) int { return 50 }})
	// pts 2, 3 (conv 1: 100 + 50 receipt + 100 = 250), then pts 4 (conv 2: 100 + 10*50 = 600) → over.
	got, err := svc.Difference(context.Background(), identity.Caller{User: "bob"}, 1)
	if err != nil || len(got.Updates) != 2 || !got.More || got.Pts != 3 || len(got.Receipts) != 1 || got.Receipts[0].ConvID != 1 {
		t.Fatalf("page = %d updates, more %v, pts %d, receipts %+v (err %v); want pts 2..3, more, conv 1's receipt only",
			len(got.Updates), got.More, got.Pts, got.Receipts, err)
	}
	got, _ = svc.Difference(context.Background(), identity.Caller{User: "bob"}, 3)
	if len(got.Updates) != 1 || got.More || len(got.Receipts) != 10 {
		t.Fatalf("next page = %d updates, more %v, %d receipts; want conv 2's update alone with its 10 receipts",
			len(got.Updates), got.More, len(got.Receipts))
	}
}

// fakeHistory records the History call.
type fakeHistory struct {
	conv, before int64
	limit        int
}

func (f *fakeHistory) History(_ context.Context, conv, before int64, limit int) ([]chat.Message, error) {
	f.conv, f.before, f.limit = conv, before, limit
	return []chat.Message{{ConvID: conv, ServerID: 1}}, nil
}

// TestHistoryRules: a non-member is refused before any read; limit 0 means 50, over 50 is cut to
// 50, below 0 is refused; receipts come with the first page (before 0) only.
func TestHistoryRules(t *testing.T) {
	ctx := context.Background()
	h := &fakeHistory{}
	in := liveBy{1: {{ConvID: 1, User: "alice", ReadSeq: 1}, {ConvID: 1, User: "bob", ReadSeq: 1}}}
	svc := appchat.NewDifferenceService(appchat.DifferenceDeps{History: h, Members: memberOf{1: true}, Convs: memberOf{1: true}, Live: in})
	if _, err := svc.History(ctx, identity.Caller{User: "bob"}, 2, 0, 0); !errors.Is(err, appchat.ErrForbidden) || h.conv != 0 {
		t.Fatalf("non-member: err %v, read conv %d; want ErrForbidden and no read", err, h.conv)
	}
	if _, err := svc.History(ctx, identity.Caller{User: "bob"}, 1, 0, -1); !errors.Is(err, appchat.ErrBadRequest) {
		t.Fatalf("limit -1: err %v, want ErrBadRequest", err)
	}
	got, err := svc.History(ctx, identity.Caller{User: "bob"}, 1, 0, 0)
	if err != nil || h.limit != 50 || h.before != 0 || len(got.Receipts) != 1 || got.ConvID != 1 {
		t.Fatalf("first page: limit %d, before %d, receipts %+v (err %v); want 50, 0, alice's", h.limit, h.before, got.Receipts, err)
	}
	got, _ = svc.History(ctx, identity.Caller{User: "bob"}, 1, 71, 500)
	if h.limit != 50 || h.before != 71 || got.Receipts != nil {
		t.Fatalf("older page: limit %d, before %d, receipts %+v; want 50, 71, none", h.limit, h.before, got.Receipts)
	}
}

// fakePruner records the cutoffs it was given.
type fakePruner struct{ befores []time.Time }

func (f *fakePruner) PruneUpdates(_ context.Context, before time.Time) (int64, error) {
	f.befores = append(f.befores, before)
	return 0, nil
}

// TestUpdatePrunerCutoff (F6): the job prunes what is older than the 7-day retention, by asking
// the log with now - 7 days (the log turns that into a pts cutoff).
func TestUpdatePrunerCutoff(t *testing.T) {
	now := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	f := &fakePruner{}
	p := appchat.NewUpdatePruner(f, func() time.Time { return now })
	if _, err := p.PruneOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(f.befores) != 1 || !f.befores[0].Equal(now.Add(-7*24*time.Hour)) {
		t.Fatalf("cutoffs = %v, want now - 7 days", f.befores)
	}
	if appchat.UpdateRetention != 7*24*time.Hour || appchat.UpdatePruneEvery != time.Hour {
		t.Fatalf("retention %v every %v, want 7 days every hour", appchat.UpdateRetention, appchat.UpdatePruneEvery)
	}
}

// countingConvs and countingReceipts count the round trips a page makes.
type countingConvs struct {
	everyConv
	calls int
}

func (c *countingConvs) ActiveIn(ctx context.Context, user string, convs []int64) (map[int64]bool, error) {
	c.calls++
	return c.everyConv.ActiveIn(ctx, user, convs)
}

type countingReceipts struct {
	inner appchat.ReceiptBatch
	calls int
	asked [][]int64
}

func (c *countingReceipts) ReceiptsMany(ctx context.Context, convs []int64) (map[int64][]chat.ReceiptState, error) {
	c.calls++
	c.asked = append(c.asked, append([]int64(nil), convs...))
	return c.inner.ReceiptsMany(ctx, convs)
}

// TestDifferenceReceiptReadsBatched (Task 3 MINOR a): one page touching four conversations reads
// membership once, the live receipts once, and the durable copy once, only for the conversations
// Redis had nothing for: three round trips, whatever the page size.
func TestDifferenceReceiptReadsBatched(t *testing.T) {
	log := &fakeLog{updates: updatesIn(8, func(i int) int64 { return int64(i%4 + 1) })}
	convs := &countingConvs{}
	live := &countingReceipts{inner: liveBy{1: {{ConvID: 1, User: "alice"}}, 2: {{ConvID: 2, User: "alice"}}}}
	stored := &countingReceipts{inner: liveBy{3: {{ConvID: 3, User: "carol"}}}}
	svc := appchat.NewDifferenceService(appchat.DifferenceDeps{Log: log, Convs: convs, Live: live, Stored: stored})
	got, err := svc.Difference(context.Background(), identity.Caller{User: "bob"}, 0+1)
	if err != nil || len(got.Updates) != 7 {
		t.Fatalf("page = %+v, %v", got, err)
	}
	if convs.calls != 1 || live.calls != 1 || stored.calls != 1 {
		t.Fatalf("round trips: ActiveIn %d, live %d, stored %d; want 1 each", convs.calls, live.calls, stored.calls)
	}
	if a := stored.asked[0]; len(a) != 2 || a[0] != 3 || a[1] != 4 {
		t.Fatalf("durable copy asked for %v, want only [3 4] (Redis had 1 and 2)", a)
	}
	if len(got.Receipts) != 3 {
		t.Fatalf("receipts = %+v, want alice in 1 and 2, carol in 3", got.Receipts)
	}
}

// nilReceipts answers with a nil map, as a batch reader may when it found nothing.
type nilReceipts struct{}

func (nilReceipts) ReceiptsMany(context.Context, []int64) (map[int64][]chat.ReceiptState, error) {
	return nil, nil
}

// TestDifferenceLiveNilMap (Task 3 MINOR N): a live reader that answers a nil map must not panic
// when the durable copy fills it in.
func TestDifferenceLiveNilMap(t *testing.T) {
	log := &fakeLog{updates: updatesIn(2, func(int) int64 { return 1 })}
	svc := appchat.NewDifferenceService(appchat.DifferenceDeps{Log: log, Convs: memberOf(nil).all(), Live: nilReceipts{},
		Stored: liveBy{1: {{ConvID: 1, User: "alice", ReadSeq: 2}}}})
	got, err := svc.Difference(context.Background(), identity.Caller{User: "bob"}, 0+1)
	if err != nil || len(got.Receipts) != 1 || got.Receipts[0].User != "alice" {
		t.Fatalf("receipts = %+v (%v), want alice's from the durable copy", got.Receipts, err)
	}
}
