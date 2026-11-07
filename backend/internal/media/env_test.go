package media

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/store"
	"github.com/huydang/backend/internal/testenv"
)

// env is the media service (as the core wires it) on a fresh database and an empty temp
// directory, plus the processor tests' view of the saga's files.
type env struct {
	t   *testing.T
	st  *store.Store
	srv *httptest.Server
	dir string
}

type createResp struct {
	MediaID   string `json:"media_id"`
	ChunkSize int    `json:"chunk_size"`
}

// newEnv starts the service.
func newEnv(t *testing.T) *env {
	t.Helper()
	st, err := store.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	dir := t.TempDir()
	srv := httptest.NewServer(corewire.NewMedia(corewire.MediaConfig{Store: st, Dir: dir}))
	t.Cleanup(srv.Close)
	return &env{t: t, st: st, srv: srv, dir: dir}
}

// do sends one request as user and returns the response with its body read.
func (e *env) do(user, method, path string, body []byte, header map[string]string) (*http.Response, []byte) {
	e.t.Helper()
	req, _ := http.NewRequest(method, e.srv.URL+path, bytes.NewReader(body))
	req.Header.Set(proto.HeaderUser, user)
	req.Header.Set(proto.HeaderDevice, "dev")
	for k, v := range header {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	return resp, out
}

// start POSTs /media and returns the decoded answer and status.
func (e *env) start(user string, size int64, sha, mime string) (createResp, int) {
	e.t.Helper()
	b, _ := json.Marshal(map[string]any{"size": size, "sha256": sha, "mime": mime, "name": "f.bin"})
	resp, body := e.do(user, http.MethodPost, "/media", b, nil)
	var out createResp
	json.Unmarshal(body, &out)
	return out, resp.StatusCode
}

// put PUTs chunk n with its correct hash header.
func (e *env) put(user, id string, n int, chunk []byte) int {
	e.t.Helper()
	resp, _ := e.do(user, http.MethodPut, "/media/"+id+"/chunks/"+strconv.Itoa(n), chunk,
		map[string]string{"X-Chunk-Sha256": hexSum(chunk)})
	return resp.StatusCode
}

// hexSum is the lowercase hex sha256 of b.
func hexSum(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// upload runs a whole upload of data as user and returns the media id.
func (e *env) upload(user string, data []byte) string {
	e.t.Helper()
	up, _ := e.start(user, int64(len(data)), hexSum(data), "application/octet-stream")
	for n := 0; n*up.ChunkSize < len(data); n++ {
		end := min((n+1)*up.ChunkSize, len(data))
		e.put(user, up.MediaID, n, data[n*up.ChunkSize:end])
	}
	if resp, _ := e.do(user, http.MethodPost, "/media/"+up.MediaID+"/complete", nil, nil); resp.StatusCode != http.StatusOK {
		e.t.Fatalf("complete = %d", resp.StatusCode)
	}
	return up.MediaID
}

// statusResp is the contract's status answer.
type statusResp struct {
	Stored   string `json:"stored"`
	Size     int64  `json:"size"`
	Complete bool   `json:"complete"`
	State    string `json:"state,omitempty"`
}
