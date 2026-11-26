package chat_test

import (
	"context"
	"encoding/json"
	"fmt"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"net/http"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
)

// TestPageByBytes (ZL-M6 WP1): the byte budget is measured the way the CS will encode the frame
// (json.Marshal, which escapes '<' as <), and a single message bigger than the whole budget
// is still sent alone. An empty page would make the client ask for the same cursor forever.
func TestPageByBytes(t *testing.T) {
	quotes := make([]proto.Message, proto.SyncPageSize)
	for i := range quotes {
		quotes[i] = proto.Message{ConvID: 1, ServerID: int64(i + 1), Body: strings.Repeat(`<`, 4000)}
	}
	kept, cut := httpchat.PageByBytes(quotes, proto.SyncPageBytes)
	enc, _ := json.Marshal(proto.SyncResultMsg{ConvID: 1, Messages: kept})
	if !cut || len(kept) == 0 || len(kept) == len(quotes) || len(enc) > proto.SyncPageBytes+1024 {
		t.Fatalf("kept %d of %d (cut=%v), %d bytes; want a cut page under %d", len(kept), len(quotes), cut, len(enc), proto.SyncPageBytes)
	}
	small := quotes[:3]
	if kept, cut := httpchat.PageByBytes(small, 1024); len(kept) != 1 || !cut {
		t.Fatalf("over-budget first message: kept %d (cut=%v), want 1 and cut", len(kept), cut)
	}
	plain := []proto.Message{{ConvID: 1, ServerID: 1, Body: "hi"}, {ConvID: 1, ServerID: 2, Body: "yo"}}
	if kept, cut := httpchat.PageByBytes(plain, proto.SyncPageBytes); len(kept) != 2 || cut {
		t.Fatalf("small page: kept %d (cut=%v), want 2 and not cut", len(kept), cut)
	}
}

// TestHugeReceiptSnapshotDropped (ZL-M6 review): the byte budget covers messages only. A final
// page of ~512 KiB plus the receipt snapshot of a group with thousands of members went over
// MaxFrame, which is the S1 lockout again. An oversized snapshot is dropped; the page still goes.
func TestHugeReceiptSnapshotDropped(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	body := strings.Repeat(`<`, 4000)
	for i := int64(1); i <= 20; i++ {
		if _, _, err := postgres.NewMessages(e.st).Append(ctx, chat.NewMessage{ConvID: 1, ServerID: i, Epoch: 1, Partition: conversation.PartitionOf(1),
			SenderUser: "alice", SenderDevice: "phone", ClientMsgID: fmt.Sprint("r-", i), Body: body}); err != nil {
			t.Fatal(err)
		}
	}
	pipe := e.rdb.Pipeline()
	for n := range 16000 {
		pipe.HSet(ctx, "rcpt:{1}", fmt.Sprintf("d:member-with-a-longish-name-%05d", n), 30)
	}
	if _, err := pipe.Exec(ctx); err != nil {
		t.Fatal(err)
	}
	var page proto.SyncResultMsg
	if code := post(t, srv.URL, "/sync", "bob", "pc", proto.SyncMsg{ConvID: 1}, &page); code != http.StatusOK {
		t.Fatalf("sync = %d", code)
	}
	enc, _ := json.Marshal(page)
	if len(page.Messages) != 20 || page.More || len(enc)+1 > proto.MaxFrame {
		t.Fatalf("final page: %d messages, more=%v, %d bytes; want all 20 in one frame", len(page.Messages), page.More, len(enc))
	}
}
