package main

import (
	"bytes"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/platform/auth"
)

// TestTokenCommand (ZL-M7 A9): `chat token` refuses to run without a secret (there is nothing
// to log in to), and with one prints a token the CS will accept for exactly that user and device.
func TestTokenCommand(t *testing.T) {
	t.Setenv("CHAT_AUTH_SECRET", "")
	if err := runToken([]string{"--user", "alice", "--device", "phone"}, &bytes.Buffer{}); err == nil {
		t.Fatal("minted a token without CHAT_AUTH_SECRET")
	}
	t.Setenv("CHAT_AUTH_SECRET", "cmd-test-secret")
	var out bytes.Buffer
	if err := runToken([]string{"--user", "alice", "--device", "phone", "--ttl", "5m"}, &out); err != nil {
		t.Fatal(err)
	}
	c, err := auth.Verify([]byte("cmd-test-secret"), strings.TrimSpace(out.String()), time.Now())
	if err != nil || c.Sub != "alice" || c.Dev != "phone" {
		t.Fatalf("token claims = %+v, %v", c, err)
	}
}
