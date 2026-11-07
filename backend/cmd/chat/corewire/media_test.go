package corewire_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/filesystem"
	appmedia "github.com/huydang/backend/internal/core/application/media"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/testenv"
)

// mediaEnv is the media service as the core wires it, on a fresh database and an empty temp dir.
type mediaEnv struct {
	t   *testing.T
	st  *postgres.Pool
	srv *httptest.Server
	dir string
}

func newMediaEnv(t *testing.T) *mediaEnv {
	t.Helper()
	st, err := postgres.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	dir := t.TempDir()
	srv := httptest.NewServer(corewire.NewMedia(corewire.MediaConfig{Store: st, Dir: dir}))
	t.Cleanup(srv.Close)
	return &mediaEnv{t: t, st: st, srv: srv, dir: dir}
}

// processor is the saga worker over the same store and directory.
func (e *mediaEnv) processor() *appmedia.Processor {
	return corewire.NewMediaProcessor(corewire.MediaConfig{Store: e.st, Dir: e.dir})
}

// do sends one request as user and returns the response with its body read.
func (e *mediaEnv) do(user, method, path string, body []byte, header map[string]string) (*http.Response, []byte) {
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

func hexSum(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// upload runs a whole upload of data as user and returns the media id.
func (e *mediaEnv) upload(user string, data []byte) string {
	e.t.Helper()
	b, _ := json.Marshal(map[string]any{"size": len(data), "sha256": hexSum(data), "mime": "application/octet-stream", "name": "f.bin"})
	_, body := e.do(user, http.MethodPost, "/media", b, nil)
	var up struct {
		MediaID   string `json:"media_id"`
		ChunkSize int    `json:"chunk_size"`
	}
	json.Unmarshal(body, &up)
	for n := 0; n*up.ChunkSize < len(data); n++ {
		end := min((n+1)*up.ChunkSize, len(data))
		chunk := data[n*up.ChunkSize : end]
		e.do(user, http.MethodPut, "/media/"+up.MediaID+"/chunks/"+strconv.Itoa(n), chunk, map[string]string{"X-Chunk-Sha256": hexSum(chunk)})
	}
	if resp, _ := e.do(user, http.MethodPost, "/media/"+up.MediaID+"/complete", nil, nil); resp.StatusCode != http.StatusOK {
		e.t.Fatalf("complete = %d", resp.StatusCode)
	}
	return up.MediaID
}

// getJSON GETs path as user and decodes a 2xx answer into out.
func (e *mediaEnv) getJSON(user, path string, out any) {
	e.t.Helper()
	resp, body := e.do(user, http.MethodGet, path, nil, nil)
	if resp.StatusCode >= 300 {
		e.t.Fatalf("GET %s = %d", path, resp.StatusCode)
	}
	if err := json.Unmarshal(body, out); err != nil {
		e.t.Fatal(err)
	}
}

// drain runs the saga until no job is due.
func drain(t *testing.T, p *appmedia.Processor) {
	t.Helper()
	for range 10 {
		err := p.Once(context.Background())
		if errors.Is(err, appmedia.ErrNoJob) {
			return
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	t.Fatal("saga did not settle in 10 steps")
}

// TestSagaHappyPath (ZL-M8, handbook ch11 saga): complete starts the saga in its own
// transaction; scan → preview → done leaves a preview derivative, media.state "ready" and an
// audit record. While it runs the file is "processing" and still downloadable by the owner.
func TestSagaHappyPath(t *testing.T) {
	e := newMediaEnv(t)
	id := e.upload("alice", bytes.Repeat([]byte("frame "), 2000))
	if m, _ := e.st.Media(context.Background(), id); m.State != appmedia.MediaProcessing {
		t.Fatalf("state after complete = %q, want processing", m.State)
	}
	drain(t, e.processor())
	m, _ := e.st.Media(context.Background(), id)
	step, state, _, _, _ := e.st.JobState(context.Background(), id)
	if m.State != appmedia.MediaReady || step != appmedia.StepDone || state != "done" {
		t.Fatalf("after the saga: media %q, job %s/%s; want ready, done/done", m.State, step, state)
	}
	if fi, err := os.Stat(filepath.Join(e.dir, id, "preview")); err != nil || fi.Size() != filesystem.PreviewSize {
		t.Fatalf("preview: %v %v, want %d bytes", fi, err, filesystem.PreviewSize)
	}
	tail, _ := e.st.AuditTail(context.Background(), 1)
	if len(tail) != 1 || tail[0].Action != "media.ready" {
		t.Fatalf("audit = %+v, want media.ready", tail)
	}
}

// TestSagaCompensatesOnScanFailure: a file carrying the EICAR test signature fails the scan for
// good. The saga does not retry; it compensates: no preview, media.state "rejected", an audit
// record with outcome deny, and the file is no longer downloadable or attachable, even by its
// owner. The original stays on disk (quarantine, not deletion).
func TestSagaCompensatesOnScanFailure(t *testing.T) {
	ctx := context.Background()
	e := newMediaEnv(t)
	data := append(bytes.Repeat([]byte("x"), 70000), []byte("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*")...)
	id := e.upload("alice", data) // the signature straddles the scanner's 64 KiB read boundary
	drain(t, e.processor())
	m, _ := e.st.Media(ctx, id)
	_, state, _, lastErr, _ := e.st.JobState(ctx, id)
	if m.State != appmedia.MediaRejected || state != "compensated" || lastErr == "" {
		t.Fatalf("media %q job %q (%q), want rejected / compensated with the reason", m.State, state, lastErr)
	}
	if _, err := os.Stat(filepath.Join(e.dir, id, "preview")); !os.IsNotExist(err) {
		t.Fatalf("preview of a rejected file still exists: %v", err)
	}
	if _, err := os.Stat(filepath.Join(e.dir, id, "data")); err != nil {
		t.Fatalf("the original was deleted (it must be quarantined): %v", err)
	}
	if resp, _ := e.do("alice", http.MethodGet, "/media/"+id, nil, nil); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("download of a rejected file = %d, want 404", resp.StatusCode)
	}
	if _, err := appmedia.NewAttachmentService(e.st).AttachmentFor(ctx, "alice", chat.Attachment{MediaID: id}); !errors.Is(err, appmedia.ErrMediaUnusable) {
		t.Fatalf("attaching a rejected file: %v, want ErrMediaUnusable", err)
	}
	tail, _ := e.st.AuditTail(ctx, 2) // the saga's rejection, then alice's refused download
	if len(tail) != 2 || tail[0].Action != "media.reject" || tail[0].Outcome != "deny" ||
		tail[1].Action != "media.read" || tail[1].Outcome != "deny" {
		t.Fatalf("audit = %+v, want media.reject deny then media.read deny", tail)
	}
	var st struct {
		State string `json:"state"`
	}
	e.getJSON("alice", "/media/"+id+"/status", &st)
	if st.State != appmedia.MediaRejected {
		t.Fatalf("status state = %q, want rejected", st.State)
	}
}

// crashAfterPreview does the real preview, then runs after: the point between a step's effect and
// its COMMIT where a test makes the process "die".
type crashAfterPreview struct {
	appmedia.Previewer
	after func()
}

func (c crashAfterPreview) Preview(ctx context.Context, id string) error {
	err := c.Previewer.Preview(ctx, id)
	c.after()
	return err
}

// TestSagaResumesAfterCrash: the core dies after the preview step wrote its file but before the
// step's COMMIT (simulated by cancelling the context at that point). Nothing was recorded, so
// the job is still at "preview", and the next worker (any core) runs that step again. It is
// idempotent, so the saga still ends ready, with one preview.
func TestSagaResumesAfterCrash(t *testing.T) {
	e := newMediaEnv(t)
	id := e.upload("alice", bytes.Repeat([]byte("z"), 9000))
	if err := e.processor().Once(context.Background()); err != nil { // scan
		t.Fatal(err)
	}
	ctx, crash := context.WithCancel(context.Background())
	dying := appmedia.NewProcessor(e.st, filesystem.NewScanner(e.dir),
		crashAfterPreview{Previewer: filesystem.NewPreviewer(e.dir), after: crash})
	if err := dying.Once(ctx); err == nil {
		t.Fatal("the step committed although the process 'died' before COMMIT")
	}
	step, _, _, _, _ := e.st.JobState(context.Background(), id)
	if step != appmedia.StepPreview {
		t.Fatalf("after the crash the job is at %q, want still preview", step)
	}
	if _, err := os.Stat(filepath.Join(e.dir, id, "preview")); err != nil {
		t.Fatalf("the effect should have happened before the crash: %v", err)
	}
	drain(t, e.processor()) // another core's worker
	if m, _ := e.st.Media(context.Background(), id); m.State != appmedia.MediaReady {
		t.Fatalf("after the restart: %q, want ready", m.State)
	}
}

// TestProcessorRunDrivesSagaUntilCancelled: the long-running loop every core starts. With no
// one calling Once by hand, an uploaded file must end up ready with a preview, and Run must
// return when its context is cancelled (a core that cannot stop would hang its shutdown).
func TestProcessorRunDrivesSagaUntilCancelled(t *testing.T) {
	e := newMediaEnv(t)
	id := e.upload("alice", bytes.Repeat([]byte("run "), 3000))
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { e.processor().Run(ctx); close(done) }()
	testenv.Eventually(t, 5*time.Second, "media ready", func() bool {
		m, err := e.st.Media(context.Background(), id)
		return err == nil && m.State == appmedia.MediaReady
	})
	if _, err := os.Stat(filepath.Join(e.dir, id, "preview")); err != nil {
		t.Fatalf("Run left no preview: %v", err)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not stop after its context was cancelled")
	}
}
