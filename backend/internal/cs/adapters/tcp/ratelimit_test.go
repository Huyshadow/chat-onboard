package tcp

import (
	"context"
	"fmt"
	"io"
	"path/filepath"
	"testing"
	"time"

	redisadapter "github.com/huydang/backend/internal/core/adapters/redis"

	"github.com/huydang/backend/cmd/chat/clientwire"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// TestRateLimitedKeepsOrder (ZL-M6 WP10): the real zcli bursts 100 messages at a CS that allows
// 50/s with a burst of 10. The limit must actually refuse some, and every message must still
// commit exactly once, in typing order: rate_limited is a retry, and go-back-N keeps order.
func TestRateLimitedKeepsOrder(t *testing.T) {
	ctx := context.Background()
	s := startStackWith(t, func(c *Config) { c.SendRate, c.SendBurst = 50, 10 })
	limited := metrics.RateLimited.Value()
	in, w := io.Pipe()
	cctx, stop := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		clientwire.Run(cctx, clientwire.Options{User: "alice", Device: "phone", Addrs: []string{s.addr},
			StatePath: filepath.Join(t.TempDir(), "s.json"), In: in, Out: io.Discard})
	}()
	defer func() { stop(); w.Close(); <-done }()
	pg, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer pg.Close(ctx)
	count := func() int {
		var n int
		pg.QueryRow(ctx, `SELECT count(*) FROM messages WHERE sender_user = 'alice'`).Scan(&n)
		return n
	}
	testenv.Eventually(t, 5*time.Second, "zcli connected", func() bool {
		got, _ := redisadapter.NewPresence(s.rdb).Lookup(ctx, "alice")
		return len(got) == 1
	})
	io.WriteString(w, "burst 1 100\n")
	testenv.Eventually(t, 30*time.Second, "all 100 messages committed", func() bool { return count() >= 100 })
	if metrics.RateLimited.Value() == limited {
		t.Fatal("no SEND was rate limited: the test did not exercise the limit")
	}
	// v1 has no dev_seq column: the burst's bodies ("burst k/100") carry its order instead.
	rows, err := pg.Query(ctx, `SELECT body FROM messages WHERE sender_user = 'alice' ORDER BY server_id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	want := int64(1)
	for rows.Next() {
		var body string
		rows.Scan(&body)
		if wantBody := fmt.Sprintf("burst %d/100", want); body != wantBody {
			t.Fatalf("seq order has %q where %q belongs: rate limiting reordered or duplicated", body, wantBody)
		}
		want++
	}
	if want != 101 {
		t.Fatalf("%d messages, want 100", want-1)
	}
}

// TestRateLimitedCarriesWait (ZL-M6 WP10): a rate-limited SEND_BATCH is answered rate_limited for
// its conversation with the wait in retry_after_ms. (The v1 rewrite to plain "retry" is gone with
// compat.go.)
func TestRateLimitedCarriesWait(t *testing.T) {
	s := startStackWith(t, func(c *Config) { c.SendRate, c.SendBurst = 0.1, 1 })
	c := dial(t, s.addr, "alice", "phone")
	c.sendOne(1, proto.SendItem{ClientMsgID: "a-1", Body: "x"})
	if a := c.sendBatch(1, []proto.SendItem{{ClientMsgID: "a-2", Body: "y"}}); a.Status != proto.BatchRateLimit || a.ConvID != 1 || a.RetryAfterMs <= 0 {
		t.Fatalf("ACK_BATCH %+v, want rate_limited for conv 1 with retry_after_ms", a)
	}
}

// fakePresence and fakeSubscriber stand in for Redis in tests that only need the CS itself.
type fakePresence struct{}

func (fakePresence) Register(context.Context, string, string, string) error   { return nil }
func (fakePresence) Refresh(context.Context, string, string, string) error    { return nil }
func (fakePresence) Unregister(context.Context, string, string, string) error { return nil }

type fakeSubscriber struct{}

func (fakeSubscriber) Subscribe(ctx context.Context, _ func(proto.Envelope), _ func(string), _ func()) (io.Closer, <-chan struct{}, error) {
	done := make(chan struct{})
	go func() { <-ctx.Done(); close(done) }()
	return io.NopCloser(nil), done, nil
}
