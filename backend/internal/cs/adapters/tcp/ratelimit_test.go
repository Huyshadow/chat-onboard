package tcp

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	redisadapter "github.com/huydang/backend/internal/core/adapters/redis"

	"github.com/huydang/backend/cmd/chat/clientwire"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/cs/adapters/corehttp"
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
	rows, err := pg.Query(ctx, `SELECT dev_seq, body FROM messages WHERE sender_user = 'alice' ORDER BY server_id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	want := int64(1)
	for rows.Next() {
		var dev int64
		var body string
		rows.Scan(&dev, &body)
		if dev != want {
			t.Fatalf("seq order has dev_seq %d (%q) where %d belongs: rate limiting reordered or duplicated", dev, body, want)
		}
		want++
	}
	if want != 101 {
		t.Fatalf("%d messages, want 100", want-1)
	}
}

// TestV1RateLimitedIsRetry (ZL-M6 WP10): DeskFlow speaks v1 and treats every SEND error but
// "retry" as final. A rate-limited SEND on a v1 socket must therefore say "retry", with its ref
// and no retry_after_ms; on v2 it says rate_limited with the wait.
func TestV1RateLimitedIsRetry(t *testing.T) {
	s := startStackWith(t, func(c *Config) { c.SendRate, c.SendBurst = 0.1, 1 })
	for _, v := range []int{1, 2} {
		c := dialV(t, s.addr, "alice", "phone", v)
		id := func(n int) string { return string(rune('a'+v)) + "-" + string(rune('0'+n)) }
		c.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: id(1), Body: "x"})
		c.expect(proto.Ack, &proto.AckMsg{})
		c.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: id(2), Body: "y"})
		var e proto.ErrorMsg
		c.expect(proto.Error, &e)
		want := proto.ErrorMsg{Code: proto.CodeRetry, Ref: id(2)}
		if v == 2 {
			want = proto.ErrorMsg{Code: proto.CodeRateLimited, Ref: id(2), RetryAfterMs: e.RetryAfterMs}
			if e.RetryAfterMs <= 0 {
				t.Fatalf("v2 rate_limited without retry_after_ms: %+v", e)
			}
		}
		if e != want {
			t.Fatalf("v%d: ERROR %+v, want %+v", v, e, want)
		}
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

// TestReactOpsRateLimited (MR-1): taps are unlimited, so the per-device bucket is what keeps a
// spamming client off the core. Ops past the burst get rate_limited with the wait and never reach
// the core, and a react flood does not spend the device's SEND budget. No Postgres or Redis: the
// core is a stub that ACKs every op.
func TestReactOpsRateLimited(t *testing.T) {
	var frames, sends atomic.Int64
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/frames":
			frames.Add(1)
			var in proto.ReactOpRequest
			json.NewDecoder(r.Body).Decode(&in)
			json.NewEncoder(w).Encode(proto.ReactOpReply{Ack: &proto.ReactAckMsg{OpID: in.Op.OpID, Outcome: proto.ReactApplied}})
		case "/send":
			sends.Add(1)
			json.NewEncoder(w).Encode(proto.AckMsg{})
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	t.Cleanup(core.Close)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go New(Config{Node: "cs-1", MediaURL: "http://media.test", Presence: fakePresence{}, Subscriber: fakeSubscriber{},
		Core: corehttp.New(corehttp.Config{Cores: []string{core.URL}}), SendRate: 0.1, SendBurst: 2}).Serve(ctx, ln)

	c := dial(t, ln.Addr().String(), "alice", "phone")
	limited := metrics.RateLimited.Value()
	for _, id := range []string{"r1", "r2"} {
		c.write(proto.ReactAdd, proto.ReactOpMsg{OpID: id, ConvID: 1, MessageSeq: 1, ReactID: "heart", Delta: 5})
		var ack proto.ReactAckMsg
		c.expect(proto.ReactAck, &ack)
		if ack.OpID != id {
			t.Fatalf("REACT_ACK %+v, want op %s", ack, id)
		}
	}
	c.write(proto.ReactAdd, proto.ReactOpMsg{OpID: "r3", ConvID: 1, MessageSeq: 1, ReactID: "heart", Delta: 1})
	var e proto.ErrorMsg
	c.expect(proto.Error, &e)
	if e.Code != proto.CodeRateLimited || e.Ref != "r3" || e.RetryAfterMs <= 0 {
		t.Fatalf("third op: ERROR %+v, want rate_limited for r3 with retry_after_ms", e)
	}
	if n := frames.Load(); n != 2 {
		t.Fatalf("core saw %d react ops, want 2: a limited op must not reach the core", n)
	}
	if metrics.RateLimited.Value() != limited+1 {
		t.Fatal("rate_limited metric did not count the refused op")
	}

	c.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "m1", Body: "x"})
	c.expect(proto.Ack, &proto.AckMsg{})
	if sends.Load() != 1 {
		t.Fatal("a SEND after a react flood did not reach the core: reacts and SENDs must have separate budgets")
	}
}
