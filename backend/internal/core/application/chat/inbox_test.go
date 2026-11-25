package chat_test

import (
	"context"
	"testing"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
)

type sidebar []chat.InboxItem

func (s sidebar) List(context.Context, string, int) ([]chat.InboxItem, error) { return s, nil }
func (s sidebar) Receipts(context.Context, int64) ([]chat.ReceiptState, error) {
	return nil, nil
}

type counts []int64

func (c counts) UnreadCounts(_ context.Context, user string, items []chat.InboxItem) ([]int64, error) {
	return c, nil
}

// TestInboxUnreadFromCounts: unread comes from the store's count, not from last - read.
func TestInboxUnreadFromCounts(t *testing.T) {
	svc := appchat.NewInboxService(sidebar{{ConvID: 1, LastServerID: 9000, ReadID: 100}, {ConvID: 2}}, counts{3, 0})
	got, err := svc.List(context.Background(), alicePhone)
	if err != nil || len(got) != 2 || got[0].Unread != 3 || got[1].Unread != 0 {
		t.Fatalf("items = %+v, %v; want unread 3 and 0", got, err)
	}
}
