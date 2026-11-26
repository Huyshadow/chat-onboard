package chat_test

import (
	"context"
	"errors"
	"testing"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/identity"
)

// reader is a MessageReader that returns a fixed page and records how often it was asked.
type reader struct {
	rows  []chat.Message
	err   error
	calls int
}

func (r *reader) Range(_ context.Context, _, _ int64, _ int) ([]chat.Message, error) {
	r.calls++
	return r.rows, r.err
}

type allMembers bool

func (a allMembers) IsMember(context.Context, int64, string) (bool, error) { return bool(a), nil }

type memberErr struct{}

func (memberErr) IsMember(context.Context, int64, string) (bool, error) {
	return false, errors.New("db down")
}

func page(from, to int64) []chat.Message {
	var out []chat.Message
	for s := from + 1; s <= to; s++ {
		out = append(out, chat.Message{ConvID: 1, ServerID: s})
	}
	return out
}

// Every page is read from the primary, preserving read-your-writes.
func TestSyncReadsPrimary(t *testing.T) {
	primary := &reader{rows: page(0, 2)}
	svc := appchat.NewSyncService(appchat.SyncDeps{Members: allMembers(true), Primary: primary, PageSize: 4})
	if got, err := svc.Range(context.Background(), identity.Caller{User: "alice"}, 1, 0); err != nil || len(got) != 2 {
		t.Fatalf("got %d, %v", len(got), err)
	}
	if primary.calls != 1 {
		t.Fatalf("primary reads = %d, want 1", primary.calls)
	}
}

// SYNC is a read of someone's conversation: a non-member is refused before any read.
func TestSyncChecksMembershipFirst(t *testing.T) {
	primary := &reader{}
	for name, tc := range map[string]struct {
		m    appchat.Membership
		want error
	}{"not a member": {allMembers(false), appchat.ErrForbidden}, "membership error": {memberErr{}, appchat.ErrRetry}} {
		t.Run(name, func(t *testing.T) {
			svc := appchat.NewSyncService(appchat.SyncDeps{Members: tc.m, Primary: primary, PageSize: 4})
			if _, err := svc.Range(context.Background(), identity.Caller{User: "mallory"}, 1, 0); !errors.Is(err, tc.want) {
				t.Fatalf("err = %v, want %v", err, tc.want)
			}
			if primary.calls != 0 {
				t.Fatal("a read happened before the membership check")
			}
		})
	}
}

type fakeInbox struct{ rcpts []chat.ReceiptState }

func (f fakeInbox) List(_ context.Context, _ string, limit int) ([]chat.InboxItem, error) {
	return []chat.InboxItem{{ConvID: int64(limit)}}, nil
}
func (f fakeInbox) Receipts(context.Context, int64) ([]chat.ReceiptState, error) { return f.rcpts, nil }

// The receipt snapshot leaves out the caller's own cursor, and the sidebar asks for 50.
func TestSyncReceiptsExcludeCaller(t *testing.T) {
	in := fakeInbox{rcpts: []chat.ReceiptState{{User: "alice", ReadSeq: 3}, {User: "bob", ReadSeq: 2}}}
	svc := appchat.NewSyncService(appchat.SyncDeps{Inbox: in})
	got, err := svc.Receipts(context.Background(), identity.Caller{User: "alice"}, 1)
	if err != nil || len(got) != 1 || got[0].User != "bob" {
		t.Fatalf("got %+v, %v", got, err)
	}
	items, _ := appchat.NewInboxService(in).List(context.Background(), identity.Caller{User: "alice"})
	if len(items) != 1 || items[0].ConvID != 50 {
		t.Fatalf("inbox limit = %+v, want 50", items)
	}
}
