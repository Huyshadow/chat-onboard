package cli

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// TestSyncErrorUnsticks (ZL-M6, audit C1): one SYNC answered with ERROR used to leave the
// "SYNC in flight" flag set forever, so every later gap was ignored and the conversation froze
// until a reconnect. A forbidden SYNC clears the flag (the next gap asks again); a retry SYNC is
// asked again by itself after a backoff.
func TestSyncErrorUnsticks(t *testing.T) {
	f := startFakeCS(t)
	startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns

	proto.WriteFrame(conn, proto.Deliver, proto.Message{ConvID: 1, Seq: 3})
	nextSync(t, f)
	proto.WriteFrame(conn, proto.Error, proto.ErrorMsg{Code: proto.CodeForbidden, ConvID: 1})
	time.Sleep(100 * time.Millisecond)
	proto.WriteFrame(conn, proto.Deliver, proto.Message{ConvID: 1, Seq: 4})
	if req := nextSync(t, f); req.FromSeq != 0 {
		t.Fatalf("SYNC after a forbidden one from %d, want 0", req.FromSeq)
	}

	proto.WriteFrame(conn, proto.Error, proto.ErrorMsg{Code: proto.CodeRetry, ConvID: 1})
	if req := nextSync(t, f); req.FromSeq != 0 {
		t.Fatalf("retried SYNC from %d, want 0", req.FromSeq)
	}
}
