package cli

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/testenv"
)

// TestSyncFollowsMore (ZL-M6 WP1): since pages are cut by bytes, a page of 1 message can still
// be cut. With nothing else telling the client newer seqs exist (no INBOX, no DELIVER), the old
// "only a 200-row page means more" rule stopped after one page and left the rest unsynced.
func TestSyncFollowsMore(t *testing.T) {
	f := startFakeCS(t)
	w := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns
	// HELLO_OK is on the wire before the client has installed the socket, and "sync" while
	// offline is a no-op, so type it until a SYNC shows up.
	var first proto.SyncMsg
	testenv.Eventually(t, 3*time.Second, "the first SYNC", func() bool {
		w.Write([]byte("sync 1\n"))
		select {
		case first = <-f.syncs:
			return true
		case <-time.After(100 * time.Millisecond):
			return false
		}
	})
	if first.FromSeq != 0 {
		t.Fatalf("first SYNC from %d, want 0", first.FromSeq)
	}
	proto.WriteFrame(conn, proto.SyncResult, proto.SyncResultMsg{ConvID: 1, FromSeq: 0, More: true,
		Messages: []proto.Message{{ConvID: 1, Seq: 1, Body: "big"}}})
	if req := nextSync(t, f); req.FromSeq != 1 {
		t.Fatalf("second SYNC from %d, want 1", req.FromSeq)
	}
}
