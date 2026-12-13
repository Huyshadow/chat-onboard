package postgres

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/google/uuid"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/reaction"
)

// partsFixture loads builtin reacts with parts under keys t3-parts-* and removes them (and the
// media rows they made) when the test ends.
func partsFixture(t *testing.T, st fixture, as ...reaction.Asset) {
	t.Helper()
	ctx := context.Background()
	wipe := func() {
		st.pgx.Exec(ctx, `DELETE FROM reacts WHERE react_key LIKE 't3-%'`)
		st.pgx.Exec(ctx, `DELETE FROM media WHERE name LIKE 't3-%'`)
	}
	wipe()
	t.Cleanup(wipe)
	if err := st.UpsertReacts(ctx, as); err != nil {
		t.Fatal(err)
	}
}

func partMedia(a reaction.Asset, part string) string { return a.Parts[part].MediaID.String() }

// TestCatalogueParts: Catalogue and ReactByKey return a react's parts (media id, sha256, bytes),
// and a react without parts has an empty map, not nil.
func TestCatalogueParts(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	sha := func(c string) string { return strings.Repeat(c, 64) }
	a := partsAsset("t3-parts-a", 1, false, map[string]reaction.Part{
		"idle":   {File: "a/idle.webp", SHA256: sha("3"), Bytes: 111},
		"center": {File: "a/center.json", SHA256: sha("4"), Bytes: 2222},
	})
	partsFixture(t, st, a)
	plain := reactKey(t, st)
	customReact(t, st, "alice", plain, 1, "")

	list, _, err := st.Catalogue(ctx, "alice", 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	got := byKey(list)
	x := got["t3-parts-a"]
	if len(x.Parts) != 2 || x.Parts["idle"] != (appreaction.PartRef{MediaID: partMedia(a, "idle"), SHA256: sha("3"), Bytes: 111}) ||
		x.Parts["center"] != (appreaction.PartRef{MediaID: partMedia(a, "center"), SHA256: sha("4"), Bytes: 2222}) {
		t.Fatalf("Catalogue parts = %+v", x.Parts)
	}
	if r := got[plain]; r.Parts == nil || len(r.Parts) != 0 {
		t.Fatalf("react without parts: Parts = %#v, want an empty non-nil map", r.Parts)
	}
	one, err := st.ReactByKey(ctx, "alice", "t3-parts-a")
	if err != nil {
		t.Fatal(err)
	}
	if len(one.Parts) != 2 || one.Parts["center"].Bytes != 2222 || one.Parts["idle"].SHA256 != sha("3") {
		t.Fatalf("ReactByKey parts = %+v", one.Parts)
	}
}

// TestCanReadMediaBuiltinParts: any user reads the idle and center media of a published builtin
// and of a retired builtin version (a client still on the old rev downloads it); a system media
// that is no react's part stays unreadable; so does a custom react's part for a stranger.
func TestCanReadMediaBuiltinParts(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	sha := func(c string) string { return strings.Repeat(c, 64) }
	pub := partsAsset("t3-parts-pub", 2, false, map[string]reaction.Part{
		"idle":   {File: "p/idle.webp", SHA256: sha("5"), Bytes: 10},
		"center": {File: "p/center.json", SHA256: sha("6"), Bytes: 20},
	})
	old := partsAsset("t3-parts-pub", 1, true, map[string]reaction.Part{
		"idle":   {File: "p/idle1.webp", SHA256: sha("7"), Bytes: 10},
		"center": {File: "p/center1.json", SHA256: sha("8"), Bytes: 20},
	})
	partsFixture(t, st, pub, old)

	// A system media that no react lists, and one custom react's part.
	rogue := uuid.NewString()
	if _, err := st.pgx.Exec(ctx, `INSERT INTO media (id, owner, sha256, size, mime, name, chunk_size, complete)
		VALUES ($1, 'system', $2, 5, 'image/webp', 't3-rogue', 5, true)`, rogue, sha("9")); err != nil {
		t.Fatal(err)
	}
	custom := reactKey(t, st)
	customReact(t, st, "alice", custom, 1, "")
	var customMedia string
	if err := st.pgx.QueryRow(ctx, `UPDATE reacts SET parts = jsonb_build_object('idle',
		jsonb_build_object('media_id', media_id::text, 'sha256', content_sha256, 'bytes', 1))
		WHERE react_key = $1 RETURNING media_id::text`, custom).Scan(&customMedia); err != nil {
		t.Fatal(err)
	}

	for _, c := range []struct {
		what, id, user string
		want           bool
	}{
		{"published idle", partMedia(pub, "idle"), "zed", true},
		{"published center", partMedia(pub, "center"), "zed", true},
		{"retired idle", partMedia(old, "idle"), "zed", true},
		{"retired center", partMedia(old, "center"), "zed", true},
		{"random system media", rogue, "zed", false},
		{"random system media, even for system", rogue, "alice", false},
		{"custom part, a stranger", customMedia, "zed", false},
		{"not a uuid", "x\" || true || \"", "zed", false},
	} {
		got, err := st.CanReadMedia(ctx, c.id, c.user)
		if err != nil || got != c.want {
			t.Errorf("%s: CanReadMedia(%s, %s) = %v, %v, want %v", c.what, c.id, c.user, got, err, c.want)
		}
	}
}

// TestCanReadMediaPartsUsesIndex: the builtin-part check is a jsonpath @@ with a constant, which
// the jsonb_path_ops GIN index (reacts_parts) can serve. With seqscan off the planner must pick it.
func TestCanReadMediaPartsUsesIndex(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	tx, err := st.pgx.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SET LOCAL enable_seqscan = off`); err != nil {
		t.Fatal(err)
	}
	rows, err := tx.Query(ctx, `EXPLAIN SELECT 1 FROM reacts r
		WHERE r.owner_id IS NULL AND r.parts @@ format('$.*.media_id == "%s"', $1::text)::jsonpath`, uuid.NewString())
	if err != nil {
		t.Fatal(err)
	}
	var plan strings.Builder
	for rows.Next() {
		var l string
		rows.Scan(&l)
		plan.WriteString(l + "\n")
	}
	rows.Close()
	t.Log("\n" + plan.String())
	if !strings.Contains(plan.String(), "reacts_parts") {
		b, _ := json.Marshal(plan.String())
		t.Fatalf("plan does not use reacts_parts: %s", b)
	}
}

// TestIsReactPart: a media id is a react part when some react version lists it in reacts.parts
// (builtin or custom, published or retired). An attachment, a system media no react lists and a
// string that is no uuid are not.
func TestIsReactPart(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	sha := func(c string) string { return strings.Repeat(c, 64) }
	pub := partsAsset("t3-ispart", 2, false, map[string]reaction.Part{
		"idle": {File: "p/idle.webp", SHA256: sha("a"), Bytes: 10},
	})
	old := partsAsset("t3-ispart", 1, true, map[string]reaction.Part{
		"idle": {File: "p/idle1.webp", SHA256: sha("b"), Bytes: 10},
	})
	partsFixture(t, st, pub, old)
	rogue := uuid.NewString()
	if _, err := st.pgx.Exec(ctx, `INSERT INTO media (id, owner, sha256, size, mime, name, chunk_size, complete)
		VALUES ($1, 'system', $2, 5, 'image/webp', 't3-ispart-rogue', 5, true)`, rogue, sha("c")); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		what, id string
		want     bool
	}{
		{"published part", partMedia(pub, "idle"), true},
		{"retired part", partMedia(old, "idle"), true},
		{"system media of no react", rogue, false},
		{"unknown id", uuid.NewString(), false},
		{"not a uuid", "x\" || true || \"", false},
	} {
		got, err := st.IsReactPart(ctx, c.id)
		if err != nil || got != c.want {
			t.Errorf("%s: IsReactPart(%s) = %v, %v, want %v", c.what, c.id, got, err, c.want)
		}
	}
}
