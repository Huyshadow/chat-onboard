package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/testenv"
)

// freePort returns a loopback port nothing listens on right now.
func freePort(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return fmt.Sprint(ln.Addr().(*net.TCPAddr).Port)
}

// TestCoreDrainKeepsLeases (ZL-M6, audit shutdown (a)): a real core, in this process, gets
// SIGTERM (ctx cancelled) while a request is still in flight for longer than the 3s lease TTL.
// The lease loop used to stop at the signal, so the core lost its partitions in the middle of
// its own graceful drain. It must keep them until the drain ends, then release them all.
func TestCoreDrainKeepsLeases(t *testing.T) {
	t.Setenv("CHAT_PG", testenv.PGURL(t))
	rdb := testenv.Redis(t)
	t.Setenv("CHAT_REDIS_DB", fmt.Sprint(testenv.TestRedisDB))
	port := freePort(t)
	base := "http://127.0.0.1:" + port
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- runCore(ctx, []string{"--node", "core-drain", "--listen", "127.0.0.1:" + port, "--media-dir", t.TempDir()})
	}()
	owner := func() string { v, _ := rdb.Get(context.Background(), "seq:owner:0").Result(); return v }
	testenv.Eventually(t, 10*time.Second, "the core to own partition 0", func() bool {
		return strings.HasPrefix(owner(), "core-drain|")
	})

	body, w := io.Pipe()
	req, _ := http.NewRequest(http.MethodPost, base+"/read", body)
	req.Header.Set("X-Chat-User", "alice")
	req.Header.Set("X-Chat-Device", "phone")
	answered := make(chan int, 1)
	go func() {
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			answered <- 0
			return
		}
		resp.Body.Close()
		answered <- resp.StatusCode
	}()
	io.WriteString(w, `{"conv_id":1,`) // the handler is now blocked reading the rest of the body
	time.Sleep(200 * time.Millisecond)

	cancel() // SIGTERM
	time.Sleep(3500 * time.Millisecond)
	if v := owner(); !strings.HasPrefix(v, "core-drain|") {
		t.Fatalf("3.5s into the drain partition 0 is %q: the lease expired while a request was still being served", v)
	}
	io.WriteString(w, `"up_to_seq":0}`)
	w.Close()
	if code := <-answered; code != http.StatusOK {
		t.Fatalf("the in-flight READ got %d, want 200 (READ_ACK, v1/3)", code)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("runCore did not return after the drain")
	}
	if v := owner(); v != "" {
		t.Fatalf("after shutdown partition 0 is still %q, want released", v)
	}
}

// TestDrainAfter (ZL-M7 A2, handbook ch02/ch13/ch14): the readiness check must fail the moment
// SIGTERM arrives, while the context that stops serving is cancelled only `delay` later. In
// that window a load balancer sees /readyz fail and stops routing new work here, while requests
// it already routed still get answers. Shut down first and they get connection refused instead.
func TestDrainAfter(t *testing.T) {
	parent, cancel := context.WithCancel(context.Background())
	serve, ready := drainAfter(parent, 300*time.Millisecond)
	if err := ready(context.Background()); err != nil {
		t.Fatalf("ready before SIGTERM = %v, want nil", err)
	}
	cancel()
	testenv.Eventually(t, time.Second, "readiness to fail after SIGTERM", func() bool {
		return ready(context.Background()) != nil
	})
	if serve.Err() != nil {
		t.Fatal("serving stopped at SIGTERM; it must keep going for the drain delay")
	}
	select {
	case <-serve.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("serving never stopped after the drain delay")
	}
}

// TestCoreFailsReadinessBeforeShutdown: a real core gets SIGTERM; for the drain delay /readyz
// answers 503 naming "draining" while /healthz (liveness) and the chat API still answer.
func TestCoreFailsReadinessBeforeShutdown(t *testing.T) {
	t.Setenv("CHAT_PG", testenv.PGURL(t))
	testenv.Redis(t)
	t.Setenv("CHAT_REDIS_DB", fmt.Sprint(testenv.TestRedisDB))
	port := freePort(t)
	base := "http://127.0.0.1:" + port
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- runCore(ctx, []string{"--node", "core-ready", "--listen", "127.0.0.1:" + port,
			"--media-dir", t.TempDir(), "--drain-delay", "1500ms"})
	}()
	get := func(path string) (int, string) {
		resp, err := http.Get(base + path)
		if err != nil {
			return 0, err.Error()
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}
	testenv.Eventually(t, 10*time.Second, "the core to be ready", func() bool {
		code, _ := get("/readyz")
		return code == http.StatusOK
	})
	cancel() // SIGTERM
	testenv.Eventually(t, time.Second, "/readyz to fail with draining", func() bool {
		code, body := get("/readyz")
		return code == http.StatusServiceUnavailable && strings.Contains(body, "draining")
	})
	if code, _ := get("/healthz"); code != http.StatusOK {
		t.Fatalf("/healthz during the drain = %d, want 200 (liveness must not restart a draining process)", code)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("runCore did not return after the drain delay")
	}
}
