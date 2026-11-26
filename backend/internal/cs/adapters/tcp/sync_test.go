package tcp

import (
	"context"
	"fmt"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
)

// TestQuoteHeavySyncOverSocket (ZL-M6 WP1, audit S1): 200 messages of 4000 '"' characters encode
// to ~1.6 MB, because JSON escapes each '"' as two bytes. As one page that is over the 1 MiB
// frame cap: the CS's write failed, the socket closed, the client reconnected and asked for the
// same page again, forever. Every member who had to catch up was locked out of the conversation.
// Now the page is cut by bytes, says more:true, and the socket survives to fetch the rest.
func TestQuoteHeavySyncOverSocket(t *testing.T) {
	ctx := context.Background()
	s := startStackFull(t)
	body := strings.Repeat(`"`, 4000)
	for i := int64(1); i <= proto.SyncPageSize; i++ {
		if _, _, err := postgres.NewMessages(s.st).Append(ctx, chat.NewMessage{ConvID: 1, ServerID: i, Epoch: 1, Partition: conversation.PartitionOf(1),
			SenderUser: "alice", SenderDevice: "phone", ClientMsgID: fmt.Sprint("q-", i), Body: body}); err != nil {
			t.Fatal(err)
		}
	}
	bob := dial(t, s.addr, "bob", "pc")
	var from int64
	pages := 0
	for {
		bob.write(proto.Sync, proto.SyncMsg{ConvID: 1, FromSeq: from})
		var page proto.SyncResultMsg
		bob.expect(proto.SyncResult, &page)
		pages++
		if len(page.Messages) == 0 {
			t.Fatalf("page %d from #%d is empty with more=%v", pages, from, page.More)
		}
		for _, m := range page.Messages {
			if m.ServerID != from+1 || m.Body != body {
				t.Fatalf("page %d: got #%d (%d bytes), want #%d", pages, m.ServerID, len(m.Body), from+1)
			}
			from = m.ServerID
		}
		if !page.More {
			break
		}
		if page.Receipts != nil {
			t.Fatalf("page %d says more but carries the receipt snapshot", pages)
		}
	}
	if from != proto.SyncPageSize || pages < 2 {
		t.Fatalf("synced to #%d in %d pages, want #200 in at least 2", from, pages)
	}
}
