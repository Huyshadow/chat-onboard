package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/filesystem"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/domain/reaction"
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

	dir := t.TempDir()
	blobs := filesystem.NewBlobs(t.TempDir())
	idle := writeFile(t, dir, "x/idle.webp", webp("loadtest"))
	entry := func(id, key, renderer string) string {
		return `{"id":"` + id + `","key":"` + key + `","version":1,"display_name":"X","renderer":"` + renderer +
			`","parts":{"idle":` + idle + `}}`
	}
	write := func(body string) string {
		p := filepath.Join(dir, "manifest.json")
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	good := write(`{"reacts":[` + entry("00000000-0000-7000-8000-0000000000b1", "t4-cli-a", "svg") + `,` +
		entry("00000000-0000-7000-8000-0000000000b2", "t4-cli-b", "svg") + `]}`)
	for i := 0; i < 2; i++ { // the second run proves a reload is an update, not a duplicate-key error
		var out bytes.Buffer
		if err := reactsLoad(ctx, st, blobs, good, &out); err != nil || out.String() != "loaded 2 reacts\n" {
			t.Fatalf("load %d = %q, %v", i, out.String(), err)
		}
	}

	bad := write(`{"reacts":[` + entry("00000000-0000-7000-8000-0000000000b3", "t4-cli-c", "svg") + `,` +
		entry("00000000-0000-7000-8000-0000000000b4", "t4-cli-d", "gif") + `]}`)
	var out bytes.Buffer
	if err := reactsLoad(ctx, st, blobs, bad, &out); err == nil || !strings.Contains(err.Error(), "renderer") {
		t.Fatalf("bad manifest: err = %v, want one naming renderer", err)
	}
	var n int
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM reacts WHERE react_key = 't4-cli-c'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("rows of the rejected manifest = %d (err %v), want 0", n, err)
	}

	if err := runReacts(ctx, nil); err == nil || !strings.Contains(err.Error(), "usage: chat reacts load") {
		t.Fatalf("no args: err = %v, want the usage error", err)
	}
	if err := reactsLoad(ctx, st, blobs, filepath.Join(t.TempDir(), "missing.json"), &out); err == nil {
		t.Fatal("a missing manifest file was accepted")
	}
}

// webp is a tiny file with a WebP header; salt makes its bytes (and sha256) unique.
func webp(salt string) []byte { return []byte("RIFF\x04\x00\x00\x00WEBPVP8 " + salt) }

// writeFile writes data at dir/rel and returns the manifest part JSON for it.
func writeFile(t *testing.T, dir, rel string, data []byte) string {
	t.Helper()
	p := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, data, 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(data)
	return fmt.Sprintf(`{"file":%q,"sha256":%q,"bytes":%d}`, rel, hex.EncodeToString(sum[:]), len(data))
}

// TestReactsLoadWritesBlobs: after a load every part's bytes can be opened by its media id, and a
// file that does not match its manifest sha256 fails the load before anything is written.
func TestReactsLoadWritesBlobs(t *testing.T) {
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
	t.Cleanup(func() { conn.Close(ctx) })
	wipe := func() { conn.Exec(ctx, `DELETE FROM reacts WHERE react_key LIKE 't2-blobs-%'`) }
	wipe()
	t.Cleanup(wipe)

	dir, blobs := t.TempDir(), filesystem.NewBlobs(t.TempDir())
	lottie := []byte(`{"v":"5.7.0","layers":[]}`)
	idle := writeFile(t, dir, "fire/idle.webp", webp("blobs-ok"))
	center := writeFile(t, dir, "fire/center.json", lottie)
	manifest := filepath.Join(dir, "manifest.json")
	body := func(id, key, parts string) string {
		return `{"reacts":[{"id":"` + id + `","key":"` + key + `","version":1,"display_name":"Fire","parts":` + parts + `}]}`
	}
	if err := os.WriteFile(manifest, []byte(body("00000000-0000-7000-8000-0000000000c1", "t2-blobs-ok",
		`{"idle":`+idle+`,"center":`+center+`}`)), 0o600); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := reactsLoad(ctx, st, blobs, manifest, &out); err != nil {
		t.Fatal(err)
	}
	var idleID, centerID string
	if err := conn.QueryRow(ctx, `SELECT parts->'idle'->>'media_id', parts->'center'->>'media_id' FROM reacts WHERE react_key = 't2-blobs-ok'`).
		Scan(&idleID, &centerID); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string][]byte{idleID: webp("blobs-ok"), centerID: lottie} {
		r, size, err := blobs.Open(id)
		if err != nil {
			t.Fatalf("Open(%s): %v", id, err)
		}
		got, _ := io.ReadAll(r)
		r.Close()
		if !bytes.Equal(got, want) || size != int64(len(want)) {
			t.Fatalf("media %s = %q (size %d), want %q", id, got, size, want)
		}
	}
	// A rerun is harmless.
	if err := reactsLoad(ctx, st, blobs, manifest, &out); err != nil {
		t.Fatal(err)
	}

	// The manifest says one thing, the file is another: nothing loads, no blob is written.
	badBlobs := filesystem.NewBlobs(t.TempDir())
	good := writeFile(t, dir, "bad/idle.webp", webp("blobs-bad"))
	if err := os.WriteFile(filepath.Join(dir, "bad", "idle.webp"), webp("blobs-BAD"), 0o600); err != nil { // same length, other bytes
		t.Fatal(err)
	}
	if err := os.WriteFile(manifest, []byte(body("00000000-0000-7000-8000-0000000000c2", "t2-blobs-bad", `{"idle":`+good+`}`)), 0o600); err != nil {
		t.Fatal(err)
	}
	err = reactsLoad(ctx, st, badBlobs, manifest, &out)
	if err == nil || !strings.Contains(err.Error(), "sha256") || !strings.Contains(err.Error(), "bad/idle.webp") {
		t.Fatalf("err = %v, want one naming the sha256 and the file", err)
	}
	var n int
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM reacts WHERE react_key = 't2-blobs-bad'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("rows of the rejected load = %d (err %v), want 0", n, err)
	}
	for _, id := range []string{idleID, centerID} {
		if _, _, err := badBlobs.Open(id); err == nil {
			t.Fatal("a blob was written by a rejected load")
		}
	}

	// The part cap is the wire cap.
	if reaction.MaxPartBytes != proto.MaxReactBytes {
		t.Fatalf("MaxPartBytes = %d, proto.MaxReactBytes = %d", reaction.MaxPartBytes, proto.MaxReactBytes)
	}
}
