package postgres

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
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
		st.pgx.Exec(context.Background(), `DELETE FROM message_reactions WHERE react_key = $1`, key)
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
	for i, key := range []string{"like", "heart", "haha", "wow", "sad", "angry"} {
		a, ok := seen[key]
		if !ok || a.Retired || a.Version != 1 {
			t.Errorf("react %s = %+v (present=%v), want published version 1", key, a, ok)
			continue
		}
		wantID := fmt.Sprintf("00000000-0000-7000-8000-00000000000%d", i+1)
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
			a.ID = g.ID // the id of the first insert is kept
			if g != a {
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

// TestReactionPrimaryKey: one user can put one react on one message once.
func TestReactionPrimaryKey(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	seq := reactMsg(t, st, 1)
	q := `INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id) VALUES (1, $1, 'bob', 'like', $2)`
	if _, err := st.pgx.Exec(ctx, q, seq, likeID); err != nil {
		t.Fatal(err)
	}
	_, err := st.pgx.Exec(ctx, q, seq, likeID)
	wantPgCode(t, err, "23505")
}

// TestReactionKeyMustMatchAsset: the composite FK stops a row claiming heart while pointing at
// the like asset.
func TestReactionKeyMustMatchAsset(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	seq := reactMsg(t, st, 1)
	_, err := st.pgx.Exec(ctx,
		`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id) VALUES (1, $1, 'bob', 'heart', $2)`,
		seq, likeID)
	wantPgCode(t, err, "23503")
}

// TestReactionMustTargetMessage: a reaction needs a message (and a registered user) to point at.
func TestReactionMustTargetMessage(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	_, err := st.pgx.Exec(ctx,
		`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id) VALUES (1, 99, 'bob', 'like', $1)`, likeID)
	wantPgCode(t, err, "23503")
	seq := reactMsg(t, st, 1)
	_, err = st.pgx.Exec(ctx,
		`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id) VALUES (1, $1, 'nobody-t4', 'like', $2)`, seq, likeID)
	wantPgCode(t, err, "23503")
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

// TestReactionsSurviveMemberDelete: reactions hang off users, not off membership, so removing a
// conv_members row (RC-2 Q7) leaves what the person reacted. conv_members is not truncated
// between tests, so bob's row is put back exactly as it was.
func TestReactionsSurviveMemberDelete(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	var bobRow []byte
	if err := st.pgx.QueryRow(ctx, `SELECT to_jsonb(m) FROM conv_members m WHERE conv_id = 2 AND user_id = 'bob'`).Scan(&bobRow); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		c := context.Background()
		if _, err := st.pgx.Exec(c, `DELETE FROM conv_members WHERE conv_id = 2 AND user_id = 'bob'`); err != nil {
			t.Errorf("clear bob: %v", err)
		}
		if _, err := st.pgx.Exec(c,
			`INSERT INTO conv_members SELECT * FROM jsonb_populate_record(NULL::conv_members, $1::jsonb)`, bobRow); err != nil {
			t.Errorf("restore bob's conv_members row: %v", err)
		}
	})

	seq := reactMsg(t, st, 2)
	if _, err := st.pgx.Exec(ctx,
		`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id) VALUES (2, $1, 'bob', 'like', $2)`,
		seq, likeID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.pgx.Exec(ctx, `DELETE FROM conv_members WHERE conv_id = 2 AND user_id = 'bob'`); err != nil {
		t.Fatalf("delete bob's membership: %v", err)
	}
	if n := count(t, st, `SELECT count(*) FROM message_reactions WHERE conv_id = 2 AND user_id = 'bob'`); n != 1 {
		t.Fatalf("bob's reactions after leaving = %d, want 1", n)
	}
}

// TestReactionIndexUsed: the counts per react and the who-reacted page both read
// message_reactions_by_react. enable_seqscan is off so the nearly empty test table does not
// hide the plan (a tiny table is always scanned sequentially).
func TestReactionIndexUsed(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	seq := reactMsg(t, st, 1)
	for _, u := range []string{"alice", "bob", "carol"} {
		if _, err := st.pgx.Exec(ctx,
			`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id) VALUES (1, $1, $2, 'like', $3)`,
			seq, u, likeID); err != nil {
			t.Fatal(err)
		}
	}
	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, `SET enable_seqscan = off`); err != nil {
		t.Fatal(err)
	}
	for name, q := range map[string]string{
		"count per react": fmt.Sprintf(`EXPLAIN SELECT react_key, count(*) FROM message_reactions
			WHERE conv_id = 1 AND message_seq = %d GROUP BY react_key`, seq),
		"who reacted page": fmt.Sprintf(`EXPLAIN SELECT user_id FROM message_reactions
			WHERE conv_id = 1 AND message_seq = %d AND react_key = 'like' ORDER BY created_at, user_id LIMIT 20`, seq),
	} {
		rows, err := conn.Query(ctx, q)
		if err != nil {
			t.Fatal(err)
		}
		var plan []string
		for rows.Next() {
			var line string
			if err := rows.Scan(&line); err != nil {
				t.Fatal(err)
			}
			plan = append(plan, line)
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		if p := strings.Join(plan, "\n"); !strings.Contains(p, "message_reactions_by_react") {
			t.Errorf("%s plan does not use message_reactions_by_react:\n%s", name, p)
		}
	}
}
