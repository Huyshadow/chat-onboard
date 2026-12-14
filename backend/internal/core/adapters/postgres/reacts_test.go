package postgres

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/jackc/pgx/v5/pgconn"
)

const likeID = "00000000-0000-7000-8000-000000000001"

// freshReact builds a valid asset of the given key (see reactKey).
func freshReact(key string, version int, retired bool) reaction.Asset {
	return reaction.Asset{ID: uuid.New(), Key: key, Version: version, DisplayName: "T",
		Renderer: "svg", StaticPath: fmt.Sprintf("reacts/t/%d.svg", version),
		SHA256: strings.Repeat("a", 64), Retired: retired}
}

// reactKey returns a react key no other test uses, and deletes every row of that key (and the
// reactions on it) now and when the test ends. reacts is NOT truncated between tests (the six
// seeded reacts must survive), so a test that publishes or retires anything cleans up after
// itself, or -count=2 would find the first run's leftovers. Call it once per test.
func reactKey(t *testing.T, st fixture) string {
	t.Helper()
	key := "t4-" + strings.ToLower(strings.TrimPrefix(t.Name(), "Test"))
	wipe := func() {
		st.pgx.Exec(context.Background(), `DELETE FROM reacts WHERE react_key = $1`, key)
	}
	wipe()
	t.Cleanup(wipe)
	return key
}

func wantPgCode(t *testing.T, err error, code string) {
	t.Helper()
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != code {
		t.Fatalf("err = %v, want Postgres error %s", err, code)
	}
}

// reactMsg appends a message in conv 1 (alice) or conv 2 (bob) and returns its seq.
func reactMsg(t *testing.T, st fixture, conv int64) int64 {
	t.Helper()
	m := chat.NewMessage{ConvID: conv, ServerID: 1, Epoch: 1, Partition: int(conv % 16), SenderUser: "alice",
		SenderDevice: "phone", ClientMsgID: "r-1", Body: "hi"}
	if _, _, err := st.Append(context.Background(), m); err != nil {
		t.Fatal(err)
	}
	return m.ServerID
}

// TestSeededReacts: the migration seeds the six default reacts, so a fresh database and the tests
// have reacts without running `chat reacts load`.
func TestSeededReacts(t *testing.T) {
	st := open(t)
	got, err := st.Reacts(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]reaction.Asset{}
	for _, a := range got {
		seen[a.Key] = a
	}
	// 001 seeds the first six, 007 the next twenty, 009 the last six.
	for i, key := range []string{"like", "heart", "haha", "wow", "sad", "angry",
		"dislike", "fire", "adore", "clap", "thinking", "mindblown", "scream", "party", "vomit", "poo",
		"pray", "ok", "peace", "clown", "yawn", "woozy", "loveeyes", "whale", "heartfire", "moon",
		"kiss", "pill", "seenoevil", "cool", "alien", "shrug"} {
		a, ok := seen[key]
		if !ok || a.Retired || a.Version != 1 {
			t.Errorf("react %s = %+v (present=%v), want published version 1", key, a, ok)
			continue
		}
		wantID := fmt.Sprintf("00000000-0000-7000-8000-%012d", i+1)
		if a.ID.String() != wantID || a.Renderer != "svg" || a.StaticPath != "reacts/"+key+"/1.svg" {
			t.Errorf("react %s = %+v, want id %s, svg, reacts/%s/1.svg", key, a, wantID, key)
		}
	}
}

// TestOnePublishedPerKey: reacts_one_published lets a key have one published version at a time,
// so a second published version is refused until the first is retired.
func TestOnePublishedPerKey(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	key := reactKey(t, st)
	v1, v2 := freshReact(key, 1, false), freshReact(key, 2, false)
	if err := st.UpsertReacts(ctx, []reaction.Asset{v1}); err != nil {
		t.Fatal(err)
	}
	err := st.UpsertReacts(ctx, []reaction.Asset{v2})
	wantPgCode(t, err, "23505")
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.ConstraintName != "reacts_one_published" {
		t.Fatalf("violated %s, want reacts_one_published", pgErr.ConstraintName)
	}
}

// TestRetiredStillReadable: retiring a version and publishing the next keeps both rows, because
// old messages still render the asset they were sent with. Retire and publish in ONE call must
// work whatever order the manifest lists them in.
func TestRetiredStillReadable(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	key := reactKey(t, st)
	v1, v2 := freshReact(key, 1, false), freshReact(key, 2, false)
	if err := st.UpsertReacts(ctx, []reaction.Asset{v1}); err != nil {
		t.Fatal(err)
	}
	v1.Retired = true
	if err := st.UpsertReacts(ctx, []reaction.Asset{v2, v1}); err != nil { // publish listed BEFORE the retire
		t.Fatal(err)
	}
	got, err := st.Reacts(ctx)
	if err != nil {
		t.Fatal(err)
	}
	status := map[int]bool{}
	for _, a := range got {
		if a.Key == v1.Key {
			status[a.Version] = a.Retired
		}
	}
	if len(status) != 2 || !status[1] || status[2] {
		t.Fatalf("versions of %s (retired?) = %v, want v1 retired and v2 published", v1.Key, status)
	}
}

// TestUpsertReactsUpdates: a second load of the same (key, version) updates the display name,
// paths, hash and status in place (no second row of that version). The load retires the key's only
// version, so it also adds version 2 'deleted' (TestLoaderRetireAddsDeletedVersion).
func TestUpsertReactsUpdates(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	a := freshReact(reactKey(t, st), 1, false)
	if err := st.UpsertReacts(ctx, []reaction.Asset{a}); err != nil {
		t.Fatal(err)
	}
	a.DisplayName, a.StaticPath, a.AnimationPath, a.DurationMs = "Renamed", "reacts/t/new.svg", "reacts/t/new.lottie", 500
	a.SHA256, a.Retired = strings.Repeat("b", 64), true
	if err := st.UpsertReacts(ctx, []reaction.Asset{a}); err != nil {
		t.Fatal(err)
	}
	if n := count(t, st, `SELECT count(*) FROM reacts WHERE react_key = $1 AND asset_version = 1`, a.Key); n != 1 {
		t.Fatalf("rows of %s v1 = %d, want 1", a.Key, n)
	}
	got, _ := st.Reacts(ctx)
	for _, g := range got {
		if g.Key == a.Key && g.Version == 1 {
			a.ID = g.ID                   // the id of the first insert is kept
			if !reflect.DeepEqual(g, a) { // Asset holds a map now, so no ==
				t.Fatalf("stored = %+v, want %+v", g, a)
			}
			return
		}
	}
	t.Fatalf("%s not listed", a.Key)
}

// TestLoaderRetireAddsDeletedVersion: a manifest that retires a builtin's newest version (no
// published version left) adds version N+1 'deleted' with the same bytes and parts, so the
// catalogue's change cursor moves and a delta reports the retire to devices that already synced
// (as DeleteCustom does). A rerun of the same manifest adds nothing; a manifest that retires v1
// while v2 is published adds nothing either.
func TestLoaderRetireAddsDeletedVersion(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	key := reactKey(t, st)
	v1 := freshReact(key, 1, false)
	if err := st.UpsertReacts(ctx, []reaction.Asset{v1}); err != nil {
		t.Fatal(err)
	}
	_, rev, err := st.Catalogue(ctx, "alice", 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	v1.Retired = true
	for run := 0; run < 2; run++ { // the second run is a rerun: nothing more
		if err := st.UpsertReacts(ctx, []reaction.Asset{v1}); err != nil {
			t.Fatal(err)
		}
		if n := count(t, st, `SELECT count(*) FROM reacts WHERE react_key = $1`, key); n != 2 {
			t.Fatalf("run %d: rows of %s = %d, want v1 retired + v2 deleted", run, key, n)
		}
	}
	var status, static string
	if err := st.pgx.QueryRow(ctx, `SELECT status, static_path FROM reacts WHERE react_key = $1 AND asset_version = 2`, key).Scan(&status, &static); err != nil {
		t.Fatal(err)
	}
	if status != "deleted" || static != v1.StaticPath {
		t.Fatalf("v2 = %s %s, want deleted with v1's bytes (%s)", status, static, v1.StaticPath)
	}
	list, next, err := st.Catalogue(ctx, "alice", rev, nil)
	if err != nil {
		t.Fatal(err)
	}
	var seen bool
	for _, r := range list {
		if r.Key == key {
			seen = r.Deleted
		}
	}
	if !seen || next <= rev {
		t.Fatalf("delta after the retire: %+v, rev %d; want %s deleted and rev > %d", list, next, key, rev)
	}
}

// TestLoaderRetireWithPublishedAddsNothing: retiring v1 while v2 is published is a replace, not a delete.
func TestLoaderRetireWithPublishedAddsNothing(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	key := reactKey(t, st)
	v1, v2 := freshReact(key, 1, false), freshReact(key, 2, false)
	if err := st.UpsertReacts(ctx, []reaction.Asset{v1}); err != nil {
		t.Fatal(err)
	}
	v1.Retired = true
	if err := st.UpsertReacts(ctx, []reaction.Asset{v1, v2}); err != nil {
		t.Fatal(err)
	}
	if n := count(t, st, `SELECT count(*) FROM reacts WHERE react_key = $1 AND status = 'deleted'`, key); n != 0 {
		t.Fatalf("deleted versions of %s = %d, want 0", key, n)
	}
}

// TestLoaderStaleManifestSameBytes: the database owns a builtin's versions. A manifest built in
// another checkout still lists v1 (seeded id) after the database moved the key to v2 with that id
// and the same bytes: the load updates v2, never inserts v1 (which hit reacts_pkey).
func TestLoaderStaleManifestSameBytes(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	a := freshReact(reactKey(t, st), 1, false)
	if err := st.UpsertReacts(ctx, []reaction.Asset{a}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.pgx.Exec(ctx, `UPDATE reacts SET asset_version = 2 WHERE react_id = $1`, a.ID); err != nil {
		t.Fatal(err)
	}
	a.DisplayName = "Renamed"
	if err := st.UpsertReacts(ctx, []reaction.Asset{a}); err != nil {
		t.Fatal(err)
	}
	var n, version int
	var id uuid.UUID
	var name string
	if err := st.pgx.QueryRow(ctx, `SELECT count(*) OVER (), asset_version, react_id, display_name FROM reacts WHERE react_key = $1`, a.Key).Scan(&n, &version, &id, &name); err != nil {
		t.Fatal(err)
	}
	if n != 1 || version != 2 || id != a.ID || name != "Renamed" {
		t.Fatalf("rows = %d, v%d %s %q; want one row v2 %s \"Renamed\"", n, version, id, name, a.ID)
	}
}

// TestLoaderNewBytesNewVersion: new bytes for a builtin are a new version: the published one is
// retired and the new one gets a fresh id, because the manifest's seeded id already names v1. That
// holds for a manifest that raised the version (v2) and for a stale one that still says v1 (v3).
func TestLoaderNewBytesNewVersion(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	v1 := freshReact(reactKey(t, st), 1, false)
	if err := st.UpsertReacts(ctx, []reaction.Asset{v1}); err != nil {
		t.Fatal(err)
	}
	v2 := v1
	v2.Version, v2.SHA256 = 2, strings.Repeat("b", 64)
	if err := st.UpsertReacts(ctx, []reaction.Asset{v2}); err != nil {
		t.Fatal(err)
	}
	stale := v1
	stale.SHA256 = strings.Repeat("c", 64)
	if err := st.UpsertReacts(ctx, []reaction.Asset{stale}); err != nil {
		t.Fatal(err)
	}
	rows, err := st.pgx.Query(ctx, `SELECT asset_version, status, content_sha256, react_id FROM reacts WHERE react_key = $1 ORDER BY asset_version`, v1.Key)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []string
	ids := map[uuid.UUID]bool{}
	for rows.Next() {
		var version int
		var status, sha string
		var id uuid.UUID
		if err := rows.Scan(&version, &status, &sha, &id); err != nil {
			t.Fatal(err)
		}
		got = append(got, fmt.Sprintf("v%d %s %c", version, status, sha[0]))
		ids[id] = true
	}
	want := []string{"v1 retired a", "v2 retired b", "v3 published c"}
	if !reflect.DeepEqual(got, want) || len(ids) != 3 || !ids[v1.ID] {
		t.Fatalf("versions = %v (%d ids, seeded kept %v), want %v with 3 ids, v1 keeping the seeded one", got, len(ids), ids[v1.ID], want)
	}
}

// TestUpsertReactsRollsBack: one bad asset in the batch undoes the whole load.
func TestUpsertReactsRollsBack(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	ok := freshReact(reactKey(t, st), 1, false)
	bad := ok
	bad.ID, bad.Version, bad.Renderer = uuid.New(), 2, "gif"
	if err := st.UpsertReacts(ctx, []reaction.Asset{ok, bad}); err == nil {
		t.Fatal("UpsertReacts accepted renderer gif")
	}
	if n := count(t, st, `SELECT count(*) FROM reacts WHERE react_key = $1`, ok.Key); n != 0 {
		t.Fatalf("rows after a failed load = %d, want 0", n)
	}
}

// TestReactionURLRejected: asset paths are relative to the asset root; a URL would let a manifest
// make every client fetch from somewhere else.
func TestReactionURLRejected(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	key := reactKey(t, st)
	for name, q := range map[string]string{
		"static_path": `INSERT INTO reacts (react_id, react_key, asset_version, display_name, renderer, static_path, content_sha256)
			VALUES (gen_random_uuid(), $1, 1, 'x', 'svg', 'https://x/y.svg', repeat('0', 64))`,
		"animation_path": `INSERT INTO reacts (react_id, react_key, asset_version, display_name, renderer, static_path, animation_path, content_sha256)
			VALUES (gen_random_uuid(), $1, 1, 'x', 'dotlottie', 'reacts/x.svg', 'https://x/y.lottie', repeat('0', 64))`,
	} {
		if _, err := st.pgx.Exec(ctx, q, key); err == nil {
			t.Errorf("%s with a URL was accepted", name)
		} else {
			wantPgCode(t, err, "23514")
		}
	}
}
