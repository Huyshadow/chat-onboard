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
	// 001 seeds the first six, 007 the other twenty.
	for i, key := range []string{"like", "heart", "haha", "wow", "sad", "angry",
		"dislike", "fire", "adore", "clap", "thinking", "mindblown", "scream", "party", "vomit", "poo",
		"pray", "ok", "peace", "clown", "yawn", "woozy", "loveeyes", "whale", "heartfire", "moon"} {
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
// paths, hash and status in place and creates no second row.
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
	if n := count(t, st, `SELECT count(*) FROM reacts WHERE react_key = $1`, a.Key); n != 1 {
		t.Fatalf("rows for %s = %d, want 1", a.Key, n)
	}
	got, _ := st.Reacts(ctx)
	for _, g := range got {
		if g.Key == a.Key {
			a.ID = g.ID                   // the id of the first insert is kept
			if !reflect.DeepEqual(g, a) { // Asset holds a map now, so no ==
				t.Fatalf("stored = %+v, want %+v", g, a)
			}
			return
		}
	}
	t.Fatalf("%s not listed", a.Key)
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
