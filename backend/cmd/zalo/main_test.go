package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/redis/go-redis/v9"
)

// TestAdvertiseFor (ZL-M6, audit S4): the default listen address became 127.0.0.1:8001, and the
// advertised URL must follow it. The old rule prepended "http://127.0.0.1" blindly, which turns
// "127.0.0.1:8001" into the unusable "http://127.0.0.1127.0.0.1:8001" and makes every forward
// to this core fail.
func TestAdvertiseFor(t *testing.T) {
	for listen, want := range map[string]string{
		":8001":          "http://127.0.0.1:8001",
		"127.0.0.1:8001": "http://127.0.0.1:8001",
		"10.0.0.5:8002":  "http://10.0.0.5:8002",
	} {
		if got := advertiseFor(listen); got != want {
			t.Errorf("advertiseFor(%q) = %q, want %q", listen, got, want)
		}
	}
}

// TestServerTimeouts (audit S3): /media/* is client-facing, so the core's server must bound
// header reads and idle keep-alives, but must NOT bound the whole request (a chunk PUT on a slow
// link is legitimately long).
func TestServerTimeouts(t *testing.T) {
	srv := newServer("127.0.0.1:0", http.NotFoundHandler())
	if srv.ReadHeaderTimeout == 0 || srv.IdleTimeout == 0 || srv.MaxHeaderBytes == 0 {
		t.Fatalf("missing limits: %+v", srv)
	}
	if srv.ReadTimeout != 0 || srv.WriteTimeout != 0 {
		t.Fatalf("whole-request timeouts would cut slow chunk uploads: read %s write %s", srv.ReadTimeout, srv.WriteTimeout)
	}
}

// TestReadyz (ZL-M6 WP3): readiness names the dependency that failed. A core with Redis pointed
// at a closed port is alive but must not be ready, and the body must say "redis".
func TestReadyz(t *testing.T) {
	dead := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1", MaxRetries: -1})
	defer dead.Close()
	h := readyHandler(map[string]check{
		"postgres": func(context.Context) error { return nil },
		"redis":    func(ctx context.Context) error { return dead.Ping(ctx).Err() },
	})
	rec := httptest.NewRecorder()
	h(rec, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	var body map[string]any
	json.Unmarshal(rec.Body.Bytes(), &body)
	if rec.Code != http.StatusServiceUnavailable || body["ok"] != false || body["postgres"] != "ok" || body["redis"] == "ok" {
		t.Fatalf("readyz = %d %v, want 503 naming redis", rec.Code, body)
	}
	rec = httptest.NewRecorder()
	readyHandler(map[string]check{"postgres": func(context.Context) error { return nil }})(rec, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("all checks pass: readyz = %d, want 200", rec.Code)
	}
}

// TestValidateCoreFlags (ZL-M6, audit A3): each chaos switch exists in one bus mode only; used in
// the other it did nothing while the demo claimed it was crashing something.
func TestValidateCoreFlags(t *testing.T) {
	for _, c := range []struct {
		bus                 string
		chaosSkip, chaosPub bool
		ok                  bool
	}{
		{"direct", false, false, true},
		{"kafka", false, false, true},
		{"direct", true, false, true},
		{"kafka", false, true, true},
		{"kafka", true, false, false},
		{"direct", false, true, false},
		{"redis", false, false, false},
	} {
		if err := validateCoreFlags(c.bus, c.chaosSkip, c.chaosPub); (err == nil) != c.ok {
			t.Errorf("validateCoreFlags(%q, skip=%v, publish=%v) = %v, want ok=%v", c.bus, c.chaosSkip, c.chaosPub, err, c.ok)
		}
	}
}
