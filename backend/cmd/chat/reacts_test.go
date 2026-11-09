package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// TestReactsLoad: `chat reacts load` reports how many reacts it loaded, a rerun of the same file
// is harmless, and a manifest with one bad entry loads nothing. reacts is not truncated between
// tests, so the test's own key is deleted again.
func TestReactsLoad(t *testing.T) {
	ctx := context.Background()
	pg := testenv.PGURL(t)
	st, err := postgres.Open(ctx, pg)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	conn, err := pgx.Connect(ctx, pg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close(ctx) }) // registered first, so it runs after the wipe below
	wipe := func() { conn.Exec(ctx, `DELETE FROM reacts WHERE react_key LIKE 't4-cli-%'`) }
	wipe()
	t.Cleanup(wipe)

	sha := strings.Repeat("c", 64)
	entry := func(id, key, renderer string) string {
		return `{"id":"` + id + `","key":"` + key + `","version":1,"display_name":"X","renderer":"` + renderer +
			`","static_path":"reacts/x.svg","sha256":"` + sha + `"}`
	}
	write := func(body string) string {
		p := filepath.Join(t.TempDir(), "manifest.json")
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	good := write(`{"reacts":[` + entry("00000000-0000-7000-8000-0000000000b1", "t4-cli-a", "svg") + `,` +
		entry("00000000-0000-7000-8000-0000000000b2", "t4-cli-b", "svg") + `]}`)
	for i := 0; i < 2; i++ { // the second run proves a reload is an update, not a duplicate-key error
		var out bytes.Buffer
		if err := reactsLoad(ctx, st, good, &out); err != nil || out.String() != "loaded 2 reacts\n" {
			t.Fatalf("load %d = %q, %v", i, out.String(), err)
		}
	}

	bad := write(`{"reacts":[` + entry("00000000-0000-7000-8000-0000000000b3", "t4-cli-c", "svg") + `,` +
		entry("00000000-0000-7000-8000-0000000000b4", "t4-cli-d", "gif") + `]}`)
	var out bytes.Buffer
	if err := reactsLoad(ctx, st, bad, &out); err == nil || !strings.Contains(err.Error(), "renderer") {
		t.Fatalf("bad manifest: err = %v, want one naming renderer", err)
	}
	var n int
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM reacts WHERE react_key = 't4-cli-c'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("rows of the rejected manifest = %d (err %v), want 0", n, err)
	}

	if err := runReacts(ctx, nil); err == nil || !strings.Contains(err.Error(), "usage: chat reacts load") {
		t.Fatalf("no args: err = %v, want the usage error", err)
	}
	if err := reactsLoad(ctx, st, filepath.Join(t.TempDir(), "missing.json"), &out); err == nil {
		t.Fatal("a missing manifest file was accepted")
	}
}
