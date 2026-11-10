package main

import (
	"context"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/testenv"
)

// TestRunAuthRefusesEmptySecret: unlike the other roles, an empty CHAT_AUTH_SECRET is not a
// trusting demo mode for the login service; it must refuse to start and say why. No database is
// needed because the check runs first.
func TestRunAuthRefusesEmptySecret(t *testing.T) {
	t.Setenv("CHAT_AUTH_SECRET", "")
	err := runAuth(context.Background(), []string{"--listen", "127.0.0.1:" + freePortStr(), "--drain-delay", "1ms"})
	if err == nil || !strings.Contains(err.Error(), "CHAT_AUTH_SECRET") {
		t.Fatalf("runAuth = %v, want the missing-secret refusal", err)
	}
}

// TestRunAuthServesAndStops: `chat auth` answers /healthz and /readyz and the login route on one
// listener, treats an unknown account as invalid credentials, and returns nil on shutdown.
func TestRunAuthServesAndStops(t *testing.T) {
	isolateEnv(t)
	t.Setenv("CHAT_AUTH_SECRET", "role-test-secret-role-test-secret")
	addr := "127.0.0.1:" + freePortStr()
	stop := startRole(t, "runAuth", func(ctx context.Context) error {
		return runAuth(ctx, []string{"--listen", addr, "--drain-delay", "100ms"})
	})
	testenv.Eventually(t, 10*time.Second, "auth /readyz", func() bool {
		code, _ := httpGet("http://" + addr + "/readyz")
		return code == 200
	})
	if code, body := httpGet("http://" + addr + "/healthz"); code != 200 || !strings.Contains(body, "true") {
		t.Fatalf("/healthz = %d %q", code, body)
	}
	resp, err := http.Post("http://"+addr+"/auth/login", "application/json",
		strings.NewReader(`{"login":"nobody-here","password":"x","device_id":"d","platform":"web"}`))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unknown login = %d, want 401", resp.StatusCode)
	}
	// The directory (search, create conversation, conversation list) is on the same listener and
	// needs an access token: no token is the same session_ended as everywhere else.
	for _, path := range []string{"/users/search?q=ab", "/conversations", "/presence?users=ab"} {
		if code, body := httpGet("http://" + addr + path); code != http.StatusUnauthorized || !strings.Contains(body, "session_ended") {
			t.Fatalf("GET %s without a token = %d %q, want 401 session_ended", path, code, body)
		}
	}
	stop()
	if c, err := net.DialTimeout("tcp", addr, time.Second); err == nil {
		c.Close()
		t.Fatal("the auth port still accepts after shutdown")
	}
}

// TestRunAuthListenFailure: a port that is taken makes runAuth return an error instead of hanging.
func TestRunAuthListenFailure(t *testing.T) {
	isolateEnv(t)
	t.Setenv("CHAT_AUTH_SECRET", "role-test-secret-role-test-secret")
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	if err := runAuth(context.Background(), []string{"--listen", busy.Addr().String(), "--drain-delay", "1ms"}); err == nil {
		t.Error("runAuth listened on a port that is already taken")
	}
}
