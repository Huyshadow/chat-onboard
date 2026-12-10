package postgres

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
)

// customReact inserts version v of a custom react key owned by owner (status published unless
// given), and returns its react_id. reactKey's cleanup deletes the rows.
func customReact(t *testing.T, st fixture, owner, key string, v int, status string) string {
	t.Helper()
	id := uuid.NewString()
	if status == "" {
		status = "published"
	}
	if _, err := st.pgx.Exec(context.Background(), `
		INSERT INTO reacts (react_id, react_key, asset_version, display_name, renderer, static_path,
		                    content_sha256, status, owner_id, media_id)
		VALUES ($1, $2, $3, 'Mine', 'png', 'media/' || $4::text, $5, $6, $7, $4::uuid)`,
		id, key, v, uuid.NewString(), strings.Repeat("b", 63)+string(rune('0'+v)), status, owner); err != nil {
		t.Fatal(err)
	}
	return id
}

// reactOn puts user's reaction with react (id, key) on message seq of conv.
func reactOn(t *testing.T, st fixture, conv, seq int64, user, id, key string) {
	t.Helper()
	if _, err := st.pgx.Exec(context.Background(), `INSERT INTO devices (user_id, device_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, user, "catalogue-test"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.pgx.Exec(context.Background(),
		`INSERT INTO react_ops (user_id, device_id, client_react_id, conv_id, server_id, react_key, op, status, count)
		 VALUES ($1, 'catalogue-test', $2, $3, $4, $5, 'add', 'ok', 1)`,
		user, uuid.NewString(), conv, seq, key); err != nil {
		t.Fatal(err)
	}
}

func byKey(list []appreaction.React) map[string]appreaction.React {
	m := map[string]appreaction.React{}
	for _, r := range list {
		m[r.Key] = r
	}
	return m
}

// TestCatalogueBuiltinsAndMine: GET /reacts lists the builtins and the caller's own reacts, never
// another user's custom react (§8.14, Ruling R2).
func TestCatalogueBuiltinsAndMine(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	mine, theirs := reactKey(t, st), reactKey2(t, st, "theirs")
	customReact(t, st, "alice", mine, 1, "")
	customReact(t, st, "bob", theirs, 1, "")

	list, rev, err := st.Catalogue(ctx, "alice", 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	got := byKey(list)
	for _, k := range []string{"like", "heart", "haha", "wow", "sad", "angry", "dislike", "moon"} {
		if r, ok := got[k]; !ok || r.OwnerID != "" || r.Rev != 1 || r.Deleted {
			t.Errorf("builtin %s = %+v (present=%v), want owner none, rev 1, not deleted", k, r, ok)
		}
	}
	if r, ok := got[mine]; !ok || r.OwnerID != "alice" || r.Name != "Mine" || r.Renderer != "png" {
		t.Fatalf("my react = %+v (present=%v), want owner alice", r, ok)
	}
	if _, ok := got[theirs]; ok {
		t.Fatalf("bob's custom react is listed for alice")
	}
	if rev <= 0 {
		t.Fatalf("catalogue rev = %d, want > 0", rev)
	}
}

// TestCatalogueSinceRev: with since_rev the catalogue returns only what changed after it, and the
// rev it answers is where the next call starts.
func TestCatalogueSinceRev(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	key := reactKey(t, st)
	_, rev, err := st.Catalogue(ctx, "alice", 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if list, again, err := st.Catalogue(ctx, "alice", rev, nil); err != nil || len(list) != 0 || again != rev {
		t.Fatalf("nothing changed: list %+v, rev %d (err %v), want empty and rev %d", list, again, err, rev)
	}
	customReact(t, st, "alice", key, 1, "")
	list, next, err := st.Catalogue(ctx, "alice", rev, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].Key != key || next <= rev {
		t.Fatalf("after a new react: list %+v, rev %d, want only %s and rev > %d", list, next, key, rev)
	}
}

// TestReactByKeyVisibleInSharedChat: someone else's custom react is served by key to a member of a
// conversation where it is used on a message.
func TestReactByKeyVisibleInSharedChat(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	key := reactKey(t, st)
	id := customReact(t, st, "alice", key, 1, "")
	seq := reactMsg(t, st, 1) // conv 1: alice, bob
	reactOn(t, st, 1, seq, "alice", id, key)

	r, err := st.ReactByKey(ctx, "bob", key)
	if err != nil {
		t.Fatal(err)
	}
	if r.Key != key || r.OwnerID != "alice" || r.ID != id || r.Rev != 1 {
		t.Fatalf("react = %+v, want alice's %s v1", r, key)
	}
	if r, err := st.ReactByKey(ctx, "carol", "like"); err != nil || r.Key != "like" {
		t.Fatalf("builtin by key = %+v, %v; want like", r, err)
	}
}

// TestReactByKeyHiddenOtherwise: a custom react nobody showed the caller is "not found".
func TestReactByKeyHiddenOtherwise(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	key := reactKey(t, st)
	id := customReact(t, st, "alice", key, 1, "")
	seq := reactMsg(t, st, 1) // conv 1 has no carol
	reactOn(t, st, 1, seq, "alice", id, key)

	if _, err := st.ReactByKey(ctx, "carol", key); !errors.Is(err, appreaction.ErrNoReact) {
		t.Fatalf("carol: err = %v, want ErrNoReact", err)
	}
	if _, err := st.ReactByKey(ctx, "alice", "no-such-key"); !errors.Is(err, appreaction.ErrNoReact) {
		t.Fatalf("unknown key: err = %v, want ErrNoReact", err)
	}
}

// TestDeletedStaysForOldMessages: a deleted react is still served by key (old messages draw it),
// marked deleted with the same bytes, the version the old message points at stays, and a catalogue
// delta reports the deletion.
func TestDeletedStaysForOldMessages(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	key := reactKey(t, st)
	id := customReact(t, st, "alice", key, 1, "")
	seq := reactMsg(t, st, 1)
	reactOn(t, st, 1, seq, "alice", id, key)
	old, err := st.ReactByKey(ctx, "alice", key)
	if err != nil {
		t.Fatal(err)
	}
	_, rev, err := st.Catalogue(ctx, "alice", 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.DeleteCustom(ctx, "alice", key); err != nil {
		t.Fatal(err)
	}
	r, err := st.ReactByKey(ctx, "bob", key)
	if err != nil || !r.Deleted || r.Key != key || r.Rev != 2 || r.StaticPath != old.StaticPath || r.SHA256 != old.SHA256 {
		t.Fatalf("by key after delete = %+v, %v; want %s deleted at rev 2 with the bytes of %+v", r, err, key, old)
	}
	var n int
	if err := st.pgx.QueryRow(ctx, `SELECT count(*) FROM reacts WHERE react_id = $1::uuid AND react_key = $2`, id, key).Scan(&n); err != nil || n != 1 {
		t.Fatalf("the version the message points at: %d rows, %v; want it kept", n, err)
	}
	if err := st.DeleteCustom(ctx, "alice", key); err != nil {
		t.Fatalf("delete twice = %v, want a no-op", err)
	}
	if err := st.DeleteCustom(ctx, "bob", key); !errors.Is(err, appreaction.ErrNotOwner) {
		t.Fatalf("bob deletes alice's react = %v, want ErrNotOwner", err)
	}
	delta, _, err := st.Catalogue(ctx, "alice", rev, nil)
	if err != nil || len(delta) != 1 || !delta[0].Deleted {
		t.Fatalf("delta after delete = %+v, %v; want %s deleted", delta, err, key)
	}
	if first, _, err := st.Catalogue(ctx, "alice", 0, nil); err != nil || byKey(first)[key].Key != "" {
		t.Fatalf("a first fetch lists the deleted react: %v", err)
	}
}

// TestOwnerIndexExists: the "My reacts" lookup and the per-owner dedupe have their indexes.
func TestOwnerIndexExists(t *testing.T) {
	st := open(t)
	for _, name := range []string{"reacts_owner", "reacts_owner_sha"} {
		var n int
		if err := st.pgx.QueryRow(context.Background(),
			`SELECT count(*) FROM pg_indexes WHERE tablename = 'reacts' AND indexname = $1`, name).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != 1 {
			t.Errorf("index %s missing", name)
		}
	}
}

// reactKey2 is reactKey for a second key in the same test.
func reactKey2(t *testing.T, st fixture, suffix string) string {
	t.Helper()
	key := "t4-" + strings.ToLower(strings.TrimPrefix(t.Name(), "Test")) + "-" + suffix
	wipe := func() {
		st.pgx.Exec(context.Background(), `DELETE FROM reacts WHERE react_key = $1`, key)
	}
	wipe()
	t.Cleanup(wipe)
	return key
}
