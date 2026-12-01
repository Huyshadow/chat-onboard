package chat_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// startReacts serves the public react catalogue routes and /media over e's store, as core.go's
// mux does, with media bytes in a temp dir.
func (e *env) startReacts(t *testing.T) *httptest.Server {
	t.Helper()
	dir := t.TempDir()
	mux := http.NewServeMux()
	corewire.MountReacts(mux, corewire.ReactsConfig{Store: e.st, Dir: dir})
	media := corewire.NewMedia(corewire.MediaConfig{Store: e.st, Dir: dir})
	mux.Handle("/media", media)
	mux.Handle("/media/", media)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

// seedCustom inserts a published custom react of owner straight into the store.
func (e *env) seedCustom(t *testing.T, owner, key string) {
	t.Helper()
	id := uuid.NewString()
	sqlExec(t, `
		INSERT INTO reacts (react_id, react_key, asset_version, display_name, renderer, static_path, content_sha256, owner_id)
		VALUES ($1::uuid, $2, 1, 'Mine', 'png', $5, $3, $4)`,
		id, key, strings.Repeat("c", 64), owner, "media/"+id)
}

// sqlExec runs one statement on the test database without resetting it.
func sqlExec(t *testing.T, sql string, args ...any) {
	t.Helper()
	conn, err := pgx.Connect(context.Background(), testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	if _, err := conn.Exec(context.Background(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

// TestReactsCatalogueHTTP: GET /reacts lists builtins + mine with the contract's fields and a rev
// to continue from; GET /reacts/{key} is 404 for a react the caller cannot see.
func TestReactsCatalogueHTTP(t *testing.T) {
	e := newEnv(t)
	srv := e.startReacts(t)
	e.seedCustom(t, "alice", "t-http-mine")

	var cat proto.ReactCatalogue
	if code, _ := get(t, srv.URL, "/reacts", "alice", nil, &cat); code != http.StatusOK {
		t.Fatalf("GET /reacts = %d", code)
	}
	got := map[string]proto.CatalogueReact{}
	for _, r := range cat.Reacts {
		got[r.ReactKey] = r
	}
	if r := got["like"]; r.OwnerID != nil || r.Rev != 1 || r.Deleted || r.Renderer != "svg" || r.StaticPath == "" {
		t.Fatalf("like = %+v, want a builtin at rev 1", r)
	}
	if r, ok := got["t-http-mine"]; !ok || r.OwnerID == nil || *r.OwnerID != "alice" || r.Name != "Mine" {
		t.Fatalf("mine = %+v (present=%v)", r, ok)
	}
	if cat.Rev <= 0 {
		t.Fatalf("rev = %d", cat.Rev)
	}
	var again proto.ReactCatalogue
	if code, _ := get(t, srv.URL, "/reacts?since_rev="+strconv.FormatInt(cat.Rev, 10), "alice", nil, &again); code != http.StatusOK || len(again.Reacts) != 0 {
		t.Fatalf("delta = %d %+v, want 200 and nothing", code, again)
	}
	if code, _ := get(t, srv.URL, "/reacts/t-http-mine", "carol", nil, nil); code != http.StatusNotFound {
		t.Fatalf("carol GET alice's react = %d, want 404", code)
	}
	var one proto.CatalogueReact
	if code, _ := get(t, srv.URL, "/reacts/t-http-mine", "alice", nil, &one); code != http.StatusOK || one.ReactKey != "t-http-mine" {
		t.Fatalf("owner GET by key = %d %+v", code, one)
	}
	if code, _ := get(t, srv.URL, "/reacts?since_rev=-1", "alice", nil, nil); code != http.StatusBadRequest {
		t.Fatalf("since_rev=-1 = %d, want 400", code)
	}
	if code, _ := get(t, srv.URL, "/reacts", "", nil, nil); code != http.StatusBadRequest {
		t.Fatalf("no identity = %d, want 400", code)
	}
}
