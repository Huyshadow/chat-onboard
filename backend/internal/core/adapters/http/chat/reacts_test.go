package chat_test

import (
	"context"
	"encoding/json"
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

// TestCatalogueParts: GET /reacts and GET /reacts/{key} send "parts" as an object keyed by part
// name ({"media_id","sha256","bytes"}); a react without parts has "parts":{}, never null.
func TestCatalogueParts(t *testing.T) {
	e := newEnv(t)
	srv := e.startReacts(t)
	e.seedCustom(t, "alice", "t3-http-plain")
	t.Cleanup(func() { sqlExec(t, `DELETE FROM reacts WHERE react_key LIKE 't3-http-%'`) })
	mid := uuid.NewString()
	sqlExec(t, `INSERT INTO reacts (react_id, react_key, asset_version, display_name, renderer, static_path, content_sha256, owner_id, parts)
		VALUES (gen_random_uuid(), 't3-http-parts', 1, 'Mine', 'png', 'media/x', $2, 'alice',
		        jsonb_build_object('idle', jsonb_build_object('media_id', $1::text, 'sha256', $2::text, 'bytes', 123)))`,
		mid, strings.Repeat("d", 64))

	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/reacts", nil)
	req.Header.Set(proto.HeaderUser, "alice")
	req.Header.Set(proto.HeaderDevice, "pc")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var raw struct {
		Reacts []map[string]json.RawMessage `json:"reacts"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&raw); err != nil {
		t.Fatal(err)
	}
	parts := map[string]string{}
	for _, r := range raw.Reacts {
		var key string
		json.Unmarshal(r["react_key"], &key)
		parts[key] = string(r["parts"])
	}
	want := `{"idle":{"media_id":"` + mid + `","sha256":"` + strings.Repeat("d", 64) + `","bytes":123}}`
	if parts["t3-http-parts"] != want {
		t.Fatalf("parts = %s, want %s", parts["t3-http-parts"], want)
	}
	if parts["t3-http-plain"] != `{}` {
		t.Fatalf("plain parts = %q, want {}", parts["t3-http-plain"])
	}
	for k, p := range parts {
		if p == "null" || p == "" {
			t.Fatalf("%s: parts = %q, want an object", k, p)
		}
	}
	var one proto.CatalogueReact
	if code, _ := get(t, srv.URL, "/reacts/t3-http-parts", "alice", nil, &one); code != http.StatusOK ||
		one.Parts["idle"] != (proto.ReactPart{MediaID: mid, SHA256: strings.Repeat("d", 64), Bytes: 123}) {
		t.Fatalf("GET by key = %d %+v", code, one)
	}
}
