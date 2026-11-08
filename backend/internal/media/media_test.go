package media

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/router"
	"github.com/huydang/backend/internal/store"
	"github.com/huydang/backend/internal/testenv"
)

// env is one media service on a fresh database and an empty temp directory.
type env struct {
	t   *testing.T
	st  *store.Store
	srv *httptest.Server
	dir string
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
	srv := httptest.NewServer(New(st, dir).Handler())
	t.Cleanup(srv.Close)
	return &env{t: t, st: st, srv: srv, dir: dir}
}

// do sends one request as user and returns the response with its body read.
func (e *env) do(user, method, path string, body []byte, header map[string]string) (*http.Response, []byte) {
	e.t.Helper()
	req, _ := http.NewRequest(method, e.srv.URL+path, bytes.NewReader(body))
	req.Header.Set(router.HeaderUser, user)
	req.Header.Set(router.HeaderDevice, "dev")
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
	b, _ := json.Marshal(createReq{Size: size, SHA256: sha, Mime: mime, Name: "f.bin"})
	resp, body := e.do(user, http.MethodPost, "/media", b, nil)
	var out createResp
	json.Unmarshal(body, &out)
	return out, resp.StatusCode
}

// put PUTs chunk n with its correct hash header.
func (e *env) put(user, id string, n int, chunk []byte) int {
	e.t.Helper()
	resp, _ := e.do(user, http.MethodPut, "/media/"+id+"/chunks/"+strconv.Itoa(n), chunk,
		map[string]string{HeaderChunkSHA: hexSum(chunk)})
	return resp.StatusCode
}

// hexSum is the lowercase hex sha256 of b.
func hexSum(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// file returns n deterministic bytes: two full chunks and a short last one by default.
func file(n int) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(i * 7)
	}
	return b
}

// TestUploadResumeDownload is the happy path with a crash in the middle: chunks arrive out of
// order, one twice (a retry), the client "restarts" and asks status, finishes, then downloads
// the whole file and a byte range of it.
func TestUploadResumeDownload(t *testing.T) {
	e := newEnv(t)
	data := file(2*ChunkSize + 100)
	c := [][]byte{data[:ChunkSize], data[ChunkSize : 2*ChunkSize], data[2*ChunkSize:]}

	up, code := e.start("alice", int64(len(data)), hexSum(data), "video/mp4")
	if code != http.StatusOK || up.ChunkSize != ChunkSize {
		t.Fatalf("start = %d %+v", code, up)
	}
	for _, n := range []int{2, 0, 2} {
		if code := e.put("alice", up.MediaID, n, c[n]); code != http.StatusNoContent {
			t.Fatalf("put %d = %d, want 204", n, code)
		}
	}

	// "Crash": a new client process starts over. Same file → same id, and status says 0 and 2.
	again, _ := e.start("alice", int64(len(data)), hexSum(data), "video/mp4")
	if again.MediaID != up.MediaID {
		t.Fatalf("restart got id %s, want %s", again.MediaID, up.MediaID)
	}
	var st statusResp
	_, body := e.do("alice", http.MethodGet, "/media/"+up.MediaID+"/status", nil, nil)
	json.Unmarshal(body, &st)
	if st.Stored != "BQ==" || st.Complete || st.Size != int64(len(data)) {
		t.Fatalf("status = %+v, want stored BQ== (bits 0 and 2)", st)
	}
	if resp, _ := e.do("alice", http.MethodPost, "/media/"+up.MediaID+"/complete", nil, nil); resp.StatusCode != http.StatusConflict {
		t.Fatalf("complete with chunk 1 missing = %d, want 409", resp.StatusCode)
	}
	e.put("alice", up.MediaID, 1, c[1])
	if resp, body := e.do("alice", http.MethodPost, "/media/"+up.MediaID+"/complete", nil, nil); resp.StatusCode != http.StatusOK {
		t.Fatalf("complete = %d %s", resp.StatusCode, body)
	}
	if resp, _ := e.do("alice", http.MethodPost, "/media/"+up.MediaID+"/complete", nil, nil); resp.StatusCode != http.StatusOK {
		t.Fatalf("second complete = %d, want 200 (idempotent)", resp.StatusCode)
	}
	_, body = e.do("alice", http.MethodGet, "/media/"+up.MediaID+"/status", nil, nil)
	json.Unmarshal(body, &st)
	if !st.Complete || st.Stored != "Bw==" {
		t.Fatalf("status after complete = %+v, want complete with all 3 bits", st)
	}

	resp, got := e.do("alice", http.MethodGet, "/media/"+up.MediaID, nil, nil)
	if resp.StatusCode != http.StatusOK || !bytes.Equal(got, data) {
		t.Fatalf("download = %d, %d bytes, want 200 and the original %d bytes", resp.StatusCode, len(got), len(data))
	}
	if ct := resp.Header.Get("Content-Type"); ct != "video/mp4" {
		t.Fatalf("Content-Type = %q, want video/mp4 (allowlisted)", ct)
	}
	resp, got = e.do("alice", http.MethodGet, "/media/"+up.MediaID, nil, map[string]string{"Range": "bytes=10-19"})
	if resp.StatusCode != http.StatusPartialContent || !bytes.Equal(got, data[10:20]) {
		t.Fatalf("range = %d %v", resp.StatusCode, got)
	}
	if cr := resp.Header.Get("Content-Range"); cr != "bytes 10-19/"+strconv.Itoa(len(data)) {
		t.Fatalf("Content-Range = %q", cr)
	}
	resp, _ = e.do("alice", http.MethodGet, "/media/"+up.MediaID, nil, map[string]string{"Range": "bytes=99999999-"})
	if resp.StatusCode != http.StatusRequestedRangeNotSatisfiable {
		t.Fatalf("range past the end = %d, want 416", resp.StatusCode)
	}
}

// TestUploadRefusals: every way a request can be wrong, and the status it gets.
func TestUploadRefusals(t *testing.T) {
	e := newEnv(t)
	data := file(ChunkSize + 10)
	if _, code := e.start("alice", MaxSize+1, hexSum(data), "video/mp4"); code != http.StatusRequestEntityTooLarge {
		t.Fatalf("201 MiB = %d, want 413", code)
	}
	if _, code := e.start("alice", 0, hexSum(data), "video/mp4"); code != http.StatusBadRequest {
		t.Fatalf("size 0 = %d, want 400", code)
	}
	if _, code := e.start("alice", 10, "not-hex", "video/mp4"); code != http.StatusBadRequest {
		t.Fatalf("bad sha256 = %d, want 400", code)
	}
	up, _ := e.start("alice", int64(len(data)), hexSum(data), "video/mp4")
	if _, code := e.start("alice", 5, hexSum(data), "video/mp4"); code != http.StatusUnprocessableEntity {
		t.Fatalf("same sha256, other size = %d, want 422", code)
	}

	resp, _ := e.do("alice", http.MethodPut, "/media/"+up.MediaID+"/chunks/0", data[:ChunkSize],
		map[string]string{HeaderChunkSHA: hexSum([]byte("other"))})
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("wrong chunk hash = %d, want 422", resp.StatusCode)
	}
	short := data[:ChunkSize-1]
	if code := e.put("alice", up.MediaID, 0, short); code != http.StatusUnprocessableEntity {
		t.Fatalf("short middle chunk = %d, want 422", code)
	}
	if code := e.put("alice", up.MediaID, 2, data[:10]); code != http.StatusBadRequest {
		t.Fatalf("chunk 2 of 2 = %d, want 400", code)
	}
	resp, _ = e.do("alice", http.MethodPut, "/media/"+up.MediaID+"/chunks/0", data[:ChunkSize], nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("no X-Chunk-Sha256 = %d, want 400", resp.StatusCode)
	}

	// Not the owner: 404 everywhere, never 403, so an id's existence isn't confirmed.
	if code := e.put("bob", up.MediaID, 0, data[:ChunkSize]); code != http.StatusNotFound {
		t.Fatalf("bob PUT = %d, want 404", code)
	}
	for _, p := range []string{"/status", ""} {
		if resp, _ := e.do("bob", http.MethodGet, "/media/"+up.MediaID+p, nil, nil); resp.StatusCode != http.StatusNotFound {
			t.Fatalf("bob GET %q = %d, want 404", p, resp.StatusCode)
		}
	}
	if resp, _ := e.do("alice", http.MethodGet, "/media/"+up.MediaID, nil, nil); resp.StatusCode != http.StatusConflict {
		t.Fatalf("owner GET of an unfinished file = %d, want 409", resp.StatusCode)
	}

	// Chunks are each fine, but the declared whole-file hash is wrong.
	liar := file(100)
	bad, _ := e.start("alice", 100, hexSum([]byte("something else")), "image/png")
	e.put("alice", bad.MediaID, 0, liar)
	if resp, _ := e.do("alice", http.MethodPost, "/media/"+bad.MediaID+"/complete", nil, nil); resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("whole-file hash mismatch = %d, want 422", resp.StatusCode)
	}
}

// TestReadFollowsConversation: bob can download alice's file only after it is sent in a
// conversation he's in; carol (not in conv 1) never can. HTML is served as a download, never
// inline, so it can't run script on the core's origin.
func TestReadFollowsConversation(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	data := []byte("<script>alert(1)</script>")
	up, _ := e.start("alice", int64(len(data)), hexSum(data), "text/html")
	e.put("alice", up.MediaID, 0, data)
	e.do("alice", http.MethodPost, "/media/"+up.MediaID+"/complete", nil, nil)

	if resp, _ := e.do("bob", http.MethodGet, "/media/"+up.MediaID, nil, nil); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("bob before it was shared = %d, want 404", resp.StatusCode)
	}
	att, err := e.st.AttachmentFor(ctx, "alice", proto.Attachment{MediaID: up.MediaID})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := e.st.Append(ctx, store.NewMessage{ConvID: 1, Seq: 1, Epoch: 1, Partition: 1,
		SenderUser: "alice", SenderDevice: "phone", ClientMsgID: "m1", Attachment: &att}); err != nil {
		t.Fatal(err)
	}
	resp, got := e.do("bob", http.MethodGet, "/media/"+up.MediaID, nil, nil)
	if resp.StatusCode != http.StatusOK || !bytes.Equal(got, data) {
		t.Fatalf("bob after it was shared = %d", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "application/octet-stream" {
		t.Fatalf("Content-Type = %q, want application/octet-stream for text/html", ct)
	}
	if cd := resp.Header.Get("Content-Disposition"); cd != `attachment; filename=f.bin` {
		t.Fatalf("Content-Disposition = %q", cd)
	}
	if resp.Header.Get("X-Content-Type-Options") != "nosniff" || resp.Header.Get("Content-Security-Policy") != "sandbox" {
		t.Fatalf("missing nosniff / sandbox headers: %v", resp.Header)
	}
	if resp, _ := e.do("carol", http.MethodGet, "/media/"+up.MediaID, nil, nil); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("carol = %d, want 404", resp.StatusCode)
	}
}

// TestBadUploadCanRecover (review 3, #1): chunks that each pass their own hash but don't add up
// to the declared file used to wedge the upload: the bitmap stayed full, so a retrying client
// sent nothing and failed `complete` forever. A failed whole-file check must empty the bitmap.
func TestBadUploadCanRecover(t *testing.T) {
	e := newEnv(t)
	data := file(ChunkSize + 10)
	up, _ := e.start("alice", int64(len(data)), hexSum(data), "image/png")
	e.put("alice", up.MediaID, 0, file(ChunkSize + 1)[1:]) // a valid chunk with the wrong bytes
	e.put("alice", up.MediaID, 1, data[ChunkSize:])
	if resp, _ := e.do("alice", http.MethodPost, "/media/"+up.MediaID+"/complete", nil, nil); resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("complete = %d, want 422", resp.StatusCode)
	}
	var st statusResp
	_, body := e.do("alice", http.MethodGet, "/media/"+up.MediaID+"/status", nil, nil)
	json.Unmarshal(body, &st)
	if st.Stored != "AA==" {
		t.Fatalf("status after a failed complete = %q, want AA== (resend everything)", st.Stored)
	}
	e.put("alice", up.MediaID, 0, data[:ChunkSize])
	e.put("alice", up.MediaID, 1, data[ChunkSize:])
	if resp, _ := e.do("alice", http.MethodPost, "/media/"+up.MediaID+"/complete", nil, nil); resp.StatusCode != http.StatusOK {
		t.Fatalf("complete after resending = %d, want 200", resp.StatusCode)
	}
}

// TestLostChunkFileIsResent (review 3, #3): if a chunk's row survived but its file didn't (a
// rename lost to power failure, or a core with a different --media-dir), complete must say 409
// and clear that bit so the client resends it, not answer 503 "retry" forever.
func TestLostChunkFileIsResent(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	srv := httptest.NewServer(New(st, dir).Handler())
	t.Cleanup(srv.Close)
	e := &env{t: t, st: st, srv: srv}

	data := file(ChunkSize + 10)
	up, _ := e.start("alice", int64(len(data)), hexSum(data), "image/png")
	e.put("alice", up.MediaID, 0, data[:ChunkSize])
	e.put("alice", up.MediaID, 1, data[ChunkSize:])
	if err := os.Remove(filepath.Join(dir, up.MediaID, "chunks", "1")); err != nil {
		t.Fatal(err)
	}
	if resp, _ := e.do("alice", http.MethodPost, "/media/"+up.MediaID+"/complete", nil, nil); resp.StatusCode != http.StatusConflict {
		t.Fatalf("complete with a lost chunk file = %d, want 409", resp.StatusCode)
	}
	var s statusResp
	_, body := e.do("alice", http.MethodGet, "/media/"+up.MediaID+"/status", nil, nil)
	json.Unmarshal(body, &s)
	if s.Stored != "AQ==" {
		t.Fatalf("status = %q, want AQ== (chunk 1 must be resent)", s.Stored)
	}
	e.put("alice", up.MediaID, 1, data[ChunkSize:])
	if resp, _ := e.do("alice", http.MethodPost, "/media/"+up.MediaID+"/complete", nil, nil); resp.StatusCode != http.StatusOK {
		t.Fatalf("complete after resend = %d", resp.StatusCode)
	}
}

// TestFinishedFileNeverReplaced (review 3, #4): a second `complete` that assembles different
// bytes (the owner re-PUT a chunk in between) must not overwrite or delete a finished file.
func TestFinishedFileNeverReplaced(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	svc := New(st, dir)
	data := file(100)
	m, err := st.CreateMedia(context.Background(), store.Media{ID: "0192f000-0000-4000-8000-000000000001", Owner: "alice",
		SHA256: hexSum(data), Size: 100, Mime: "image/png", Name: "a.png", ChunkSize: ChunkSize})
	if err != nil {
		t.Fatal(err)
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(filepath.Join(dir, m.ID, "chunks"), 0o755))
	must(os.WriteFile(filepath.Join(dir, m.ID, "chunks", "0"), data, 0o644))
	must(svc.assemble(m))
	// The racing call: same upload, different chunk bytes on disk.
	must(os.WriteFile(filepath.Join(dir, m.ID, "chunks", "0"), file(101)[1:], 0o644))
	if err := svc.assemble(m); !errors.Is(err, errHashMismatch) {
		t.Fatalf("second assemble err = %v, want errHashMismatch", err)
	}
	got, err := os.ReadFile(filepath.Join(dir, m.ID, "data"))
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("finished file changed or vanished: err %v", err)
	}
}

// TestNULInNameIsBadRequest (review 3, #2): Postgres can't store U+0000 in text or jsonb. It
// must be refused as 400, not surface as a 503 "retry" the client would repeat forever.
func TestNULInNameIsBadRequest(t *testing.T) {
	e := newEnv(t)
	b, _ := json.Marshal(createReq{Size: 10, SHA256: hexSum([]byte("x")), Mime: "image/png", Name: "a\x00b"})
	if resp, _ := e.do("alice", http.MethodPost, "/media", b, nil); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("NUL in name = %d, want 400", resp.StatusCode)
	}
}

// TestMediaReadsAreAudited (ZL-M7 A8, handbook drill 1 "audit every access"): every download
// attempt leaves a record, refused ones included, since a run of refusals is what an
// investigator looks for (someone probing ids). The record names the user, the device and the
// file id, never the bytes.
func TestMediaReadsAreAudited(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	data := []byte("evidence")
	up, _ := e.start("alice", int64(len(data)), hexSum(data), "text/plain")
	e.put("alice", up.MediaID, 0, data)
	e.do("alice", http.MethodPost, "/media/"+up.MediaID+"/complete", nil, nil)
	e.do("bob", http.MethodGet, "/media/"+up.MediaID, nil, nil) // not shared yet: refused
	if resp, _ := e.do("alice", http.MethodGet, "/media/"+up.MediaID, nil, nil); resp.StatusCode != http.StatusOK {
		t.Fatalf("alice = %d", resp.StatusCode)
	}
	tail, err := e.st.AuditTail(ctx, 10)
	if err != nil {
		t.Fatal(err)
	}
	want := []struct{ user, outcome string }{{"bob", "deny"}, {"alice", "allow"}}
	if len(tail) != len(want) {
		t.Fatalf("audit = %+v, want %d rows", tail, len(want))
	}
	for i, w := range want {
		r := tail[i]
		if r.Action != "media.read" || r.ActorUser != w.user || r.Outcome != w.outcome ||
			r.Object != "media/"+up.MediaID || r.ActorDevice != "dev" {
			t.Fatalf("audit[%d] = %+v, want media.read by %s: %s", i, r, w.user, w.outcome)
		}
	}
}

// TestMediaTrustsTheTokenNotTheHeader (ZL-M7 A9, handbook ch16 "authenticate once, authorize on
// every resource"): /media used to take the user from X-Chat-User, which the client sets itself,
// so `curl -H 'X-Chat-User: alice'` downloaded alice's files. With a secret, identity comes only
// from a verified Bearer token: no token is 401, and bob holding his own token while claiming to
// be alice in the header is still bob (not the uploader, so 404).
func TestMediaTrustsTheTokenNotTheHeader(t *testing.T) {
	secret := []byte("media-test-secret-media-test-sec")
	st, err := store.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	srv := httptest.NewServer(New(st, t.TempDir()).WithAuth(secret).Handler())
	t.Cleanup(srv.Close)
	tok := func(user string) string {
		now := time.Now()
		return auth.Mint(secret, auth.Claims{Sub: user, Dev: "dev", Iss: auth.Issuer, Aud: auth.Audience,
			Iat: now.Unix(), Exp: now.Add(time.Minute).Unix()})
	}
	do := func(method, path, bearer, claimed string, body []byte) int {
		req, _ := http.NewRequest(method, srv.URL+path, bytes.NewReader(body))
		req.Header.Set(router.HeaderUser, claimed)
		req.Header.Set(router.HeaderDevice, "dev")
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	data := []byte("alice's file")
	b, _ := json.Marshal(createReq{Size: int64(len(data)), SHA256: hexSum(data), Mime: "text/plain", Name: "f.txt"})
	if code := do(http.MethodPost, "/media", "", "alice", b); code != http.StatusUnauthorized {
		t.Fatalf("no token = %d, want 401", code)
	}
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/media", bytes.NewReader(b))
	req.Header.Set("Authorization", "Bearer "+tok("alice"))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var up createResp
	json.NewDecoder(resp.Body).Decode(&up)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		t.Fatalf("alice with her token = %d", resp.StatusCode)
	}
	if code := do(http.MethodGet, "/media/"+up.MediaID+"/status", tok("bob"), "alice", nil); code != http.StatusNotFound {
		t.Fatalf("bob's token claiming alice = %d, want 404 (he is bob, not the uploader)", code)
	}
	if code := do(http.MethodGet, "/media/"+up.MediaID+"/status", tok("alice"), "", nil); code != http.StatusOK {
		t.Fatalf("alice's token, no header = %d, want 200", code)
	}
}
