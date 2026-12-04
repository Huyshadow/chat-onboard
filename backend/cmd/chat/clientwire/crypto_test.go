package clientwire

import (
	"bytes"
	"context"
	"path/filepath"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/client/adapters/filesystem"
	"github.com/huydang/backend/internal/client/adapters/terminal"
	appclient "github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/testenv/e2estack"
)

// offlineEngine is an Engine with a real state file, no socket and its output captured.
func offlineEngine(t *testing.T, dir string) (*appclient.Engine, appclient.Output, *bytes.Buffer, Options) {
	t.Helper()
	sp := filepath.Join(dir, "alice-phone.json")
	st, err := appclient.LoadState(filesystem.NewFileStateStore(sp))
	if err != nil {
		t.Fatal(err)
	}
	buf := &bytes.Buffer{}
	term := terminal.New(buf)
	eng := appclient.NewEngine(st, nil, term, nil, appclient.EngineOptions{User: "alice", Device: "phone"})
	return eng, term, buf, Options{User: "alice", Device: "phone", StatePath: sp}
}

// TestStartCryptoLoadsKeysOrReportsWhy: with a live key directory the client ends up with a
// Crypto (E2EE usable); with a dead one it must say "E2EE unavailable" and stay without one,
// not panic or block the plain conversations.
func TestStartCryptoLoadsKeysOrReportsWhy(t *testing.T) {
	s := e2estack.Start(t)
	eng, out, buf, opt := offlineEngine(t, t.TempDir())
	startCrypto(context.Background(), out, eng, opt, s.URL)
	if eng.Crypto() == nil {
		t.Fatalf("no Crypto after startCrypto: %q", buf.String())
	}
	eng.Crypto().Close()

	eng2, out2, buf2, opt2 := offlineEngine(t, t.TempDir())
	startCrypto(context.Background(), out2, eng2, opt2, "http://127.0.0.1:1")
	if eng2.Crypto() != nil || !strings.Contains(buf2.String(), "E2EE unavailable") {
		t.Fatalf("dead directory: crypto=%v out=%q", eng2.Crypto(), buf2.String())
	}
}
