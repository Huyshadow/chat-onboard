package tcp

import (
	"net"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/observability/metrics"
)

// TestOutboxFullCounted (ZL-M6 WP3): cutting a slow client used to be silent. A full session
// outbox must still close the socket, and now also count it, so an operator sees backpressure.
func TestOutboxFullCounted(t *testing.T) {
	server, client := net.Pipe()
	defer client.Close()
	sess := newSession(server, "bob", "pc", proto.ProtocolVersion, 0) // no writeLoop: nobody drains
	before := metrics.CSOutboxFull.Value()
	for range sessionQueue {
		if !sess.enqueue(proto.Pong, struct{}{}) {
			t.Fatal("enqueue failed before the outbox was full")
		}
	}
	if sess.enqueue(proto.Pong, struct{}{}) {
		t.Fatal("enqueue into a full outbox succeeded")
	}
	if got := metrics.CSOutboxFull.Value() - before; got != 1 {
		t.Fatalf("cs_outbox_full grew by %d, want 1", got)
	}
}
