package postgres

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/domain/reaction"
)

func partsAsset(key string, ver int, retired bool, parts map[string]reaction.Part) reaction.Asset {
	for n, p := range parts {
		p.MediaID = uuid.NewSHA1(uuid.NameSpaceOID, []byte(p.SHA256))
		parts[n] = p
	}
	r := "png"
	if len(parts) > 1 {
		r = "lottie"
	}
	return reaction.Asset{ID: uuid.New(), Key: key, Version: ver, DisplayName: key, Renderer: r,
		Retired: retired, Parts: parts, SHA256: reaction.PartsHash(parts)}
}

// TestUpsertReactsParts: a react with parts gets its parts JSON, one complete system media row per
// distinct bytes, paths from the idle and center media, and content_sha256 = PartsHash; loading the
// same assets again changes nothing, and a second react that ships the same bytes shares the row.
func TestUpsertReactsParts(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	t.Cleanup(func() { st.pgx.Exec(ctx, `DELETE FROM reacts WHERE react_key LIKE 't2-parts-%'`) })
	st.pgx.Exec(ctx, `DELETE FROM reacts WHERE react_key LIKE 't2-parts-%'`)

	sha := func(c string) string { return strings.Repeat(c, 64) }
	a := partsAsset("t2-parts-a", 1, false, map[string]reaction.Part{
		"idle":   {File: "a/idle.webp", SHA256: sha("1"), Bytes: 100},
		"center": {File: "a/center.json", SHA256: sha("2"), Bytes: 2000},
	})
	b := partsAsset("t2-parts-b", 1, false, map[string]reaction.Part{
		"idle": {File: "b/idle.webp", SHA256: sha("1"), Bytes: 100}, // same bytes as a's idle
	})

	buf := &bytes.Buffer{}
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })

	if err := st.UpsertReacts(ctx, []reaction.Asset{a, b}); err != nil {
		t.Fatal(err)
	}
	type row struct {
		parts                      string
		static, anim, hash, render string
		created                    time.Time
	}
	read := func(key string) row {
		var r row
		var anim *string
		if err := st.pgx.QueryRow(ctx, `SELECT parts::text, static_path, animation_path, content_sha256, renderer, created_at
			FROM reacts WHERE react_key = $1`, key).Scan(&r.parts, &r.static, &anim, &r.hash, &r.render, &r.created); err != nil {
			t.Fatal(err)
		}
		if anim != nil {
			r.anim = *anim
		}
		return r
	}
	ra := read("t2-parts-a")
	var got map[string]struct {
		MediaID string `json:"media_id"`
		SHA256  string `json:"sha256"`
		Bytes   int64  `json:"bytes"`
	}
	if err := json.Unmarshal([]byte(ra.parts), &got); err != nil || len(got) != 2 {
		t.Fatalf("parts = %s (%v)", ra.parts, err)
	}
	if got["idle"].SHA256 != sha("1") || got["idle"].Bytes != 100 || got["center"].Bytes != 2000 {
		t.Fatalf("parts = %s", ra.parts)
	}
	if ra.hash != reaction.PartsHash(a.Parts) || ra.render != "lottie" ||
		ra.static != "media/"+got["idle"].MediaID || ra.anim != "media/"+got["center"].MediaID {
		t.Fatalf("row = %+v", ra)
	}
	rb := read("t2-parts-b")
	if rb.anim != "" || rb.render != "png" || rb.static != ra.static {
		t.Fatalf("b = %+v, want png, no animation, the same idle media as a (%s)", rb, ra.static)
	}

	var n, complete int
	var mime, name string
	st.pgx.QueryRow(ctx, `SELECT count(*), count(*) FILTER (WHERE complete) FROM media WHERE owner = 'system'`).Scan(&n, &complete)
	if n != 2 || complete != 2 {
		t.Fatalf("system media = %d rows (%d complete), want 2: the shared idle bytes are one row", n, complete)
	}
	st.pgx.QueryRow(ctx, `SELECT mime, name FROM media WHERE sha256 = $1`, sha("2")).Scan(&mime, &name)
	if mime != "application/json" || name != "t2-parts-a-center" {
		t.Fatalf("center media = %q %q", mime, name)
	}

	// One info line, with the counts: 3 parts named, 2 new media rows, 1 reused.
	var rec map[string]any
	for _, line := range strings.Split(buf.String(), "\n") {
		var r map[string]any
		if json.Unmarshal([]byte(line), &r) == nil && r["msg"] == "react.parts_loaded" {
			if rec != nil {
				t.Fatal("react.parts_loaded logged twice for one load")
			}
			rec = r
		}
	}
	if rec == nil || rec["level"] != "INFO" || rec["reacts"] != 2.0 || rec["parts"] != 3.0 ||
		rec["media_new"] != 2.0 || rec["media_reused"] != 1.0 {
		t.Fatalf("log = %v", rec)
	}
	if _, ok := rec["ms"]; !ok {
		t.Fatalf("no ms in %v", rec)
	}

	// Reload: nothing moves.
	buf.Reset()
	if err := st.UpsertReacts(ctx, []reaction.Asset{a, b}); err != nil {
		t.Fatal(err)
	}
	if again := read("t2-parts-a"); again != ra {
		t.Fatalf("after reload %+v, was %+v", again, ra)
	}
	st.pgx.QueryRow(ctx, `SELECT count(*) FROM media WHERE owner = 'system'`).Scan(&n)
	if n != 2 || !strings.Contains(buf.String(), `"media_new":0`) || !strings.Contains(buf.String(), `"media_reused":3`) {
		t.Fatalf("reload: %d media rows, log %s", n, buf.String())
	}
}
