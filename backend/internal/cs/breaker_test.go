package cs

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// TestCallSkipsHangingCore (ZL-M6 WP5): one of two cores hangs (frozen, not dead: it accepts
// the connection and never answers). Before the breaker, every call that started at it waited
// the full timeout. After 3 timeouts the breaker opens: calls go straight to the healthy core,
// fast; after the cooldown the hanging core gets exactly one probe, which reopens the breaker.
func TestCallSkipsHangingCore(t *testing.T) {
	var hits atomic.Int64
	stop := make(chan struct{})
	hang := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		select { // an unread body hides the client's hang-up from r.Context(), so also wait on stop
		case <-r.Context().Done():
		case <-stop:
		}
	}))
	defer hang.Close()
	defer close(stop)
	good := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"items":[]}`))
	}))
	defer good.Close()
	const cooldown = 600 * time.Millisecond
	s := New(Config{Node: "cs-1", Cores: []string{hang.URL, good.URL}, CallTimeout: 150 * time.Millisecond, BreakerCooldown: cooldown})
	sess := &session{user: "bob", device: "pc"}
	call := func() time.Duration {
		start := time.Now()
		var out proto.InboxResultMsg
		if err := s.call(context.Background(), sess, "/inbox", struct{}{}, &out); err != nil {
			t.Fatalf("call failed: %v", err)
		}
		return time.Since(start)
	}
	for hits.Load() < 3 {
		call()
	}
	for i := range 10 {
		if d := call(); d > 50*time.Millisecond {
			t.Fatalf("call %d took %s with the breaker open, want it to skip the hanging core", i, d)
		}
	}
	if hits.Load() != 3 {
		t.Fatalf("the hanging core got %d requests while its breaker was open, want 3", hits.Load())
	}
	time.Sleep(cooldown)
	for range 4 {
		call()
	}
	if hits.Load() != 4 {
		t.Fatalf("after the cooldown the hanging core got %d requests in total, want exactly one probe (4)", hits.Load())
	}
}
