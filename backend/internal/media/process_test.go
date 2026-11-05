package media

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/store"
	"github.com/huydang/backend/internal/testenv"
)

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

// drain runs the saga until no job is due.
func drain(t *testing.T, p *Processor) {
	t.Helper()
	for range 10 {
		err := p.Once(context.Background())
		if errors.Is(err, store.ErrNoJob) {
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
	e := newEnv(t)
	id := e.upload("alice", bytes.Repeat([]byte("frame "), 2000))
	if m, _ := e.st.Media(context.Background(), id); m.State != store.MediaProcessing {
		t.Fatalf("state after complete = %q, want processing", m.State)
	}
	p := NewProcessor(e.st, e.dir)
	drain(t, p)
	m, _ := e.st.Media(context.Background(), id)
	step, state, _, _, _ := e.st.JobState(context.Background(), id)
	if m.State != store.MediaReady || step != store.StepDone || state != "done" {
		t.Fatalf("after the saga: media %q, job %s/%s; want ready, done/done", m.State, step, state)
	}
	if fi, err := os.Stat(filepath.Join(e.dir, id, "preview")); err != nil || fi.Size() != previewSize {
		t.Fatalf("preview: %v %v, want %d bytes", fi, err, previewSize)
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
	e := newEnv(t)
	data := append(bytes.Repeat([]byte("x"), 70000), []byte("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*")...)
	id := e.upload("alice", data) // the signature straddles the scanner's 64 KiB read boundary
	drain(t, NewProcessor(e.st, e.dir))
	m, _ := e.st.Media(ctx, id)
	_, state, _, lastErr, _ := e.st.JobState(ctx, id)
	if m.State != store.MediaRejected || state != "compensated" || lastErr == "" {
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
	if _, err := e.st.AttachmentFor(ctx, "alice", proto.Attachment{MediaID: id}); !errors.Is(err, store.ErrMediaUnusable) {
		t.Fatalf("attaching a rejected file: %v, want ErrMediaUnusable", err)
	}
	tail, _ := e.st.AuditTail(ctx, 2) // the saga's rejection, then alice's refused download
	if len(tail) != 2 || tail[0].Action != "media.reject" || tail[0].Outcome != "deny" ||
		tail[1].Action != "media.read" || tail[1].Outcome != "deny" {
		t.Fatalf("audit = %+v, want media.reject deny then media.read deny", tail)
	}
	var st statusResp
	e.getJSON("alice", "/media/"+id+"/status", &st)
	if st.State != store.MediaRejected {
		t.Fatalf("status state = %q, want rejected", st.State)
	}
}

// TestSagaResumesAfterCrash: the core dies after the preview step wrote its file but before the
// step's COMMIT (simulated by cancelling the context at that point). Nothing was recorded, so
// the job is still at "preview", and the next worker (any core) runs that step again. It is
// idempotent, so the saga still ends ready, with one preview.
func TestSagaResumesAfterCrash(t *testing.T) {
	e := newEnv(t)
	id := e.upload("alice", bytes.Repeat([]byte("z"), 9000))
	p := NewProcessor(e.st, e.dir)
	if err := p.Once(context.Background()); err != nil { // scan
		t.Fatal(err)
	}
	ctx, crash := context.WithCancel(context.Background())
	p.afterEffect = crash
	if err := p.Once(ctx); err == nil {
		t.Fatal("the step committed although the process 'died' before COMMIT")
	}
	step, _, _, _, _ := e.st.JobState(context.Background(), id)
	if step != store.StepPreview {
		t.Fatalf("after the crash the job is at %q, want still preview", step)
	}
	if _, err := os.Stat(filepath.Join(e.dir, id, "preview")); err != nil {
		t.Fatalf("the effect should have happened before the crash: %v", err)
	}
	p.afterEffect = nil
	drain(t, NewProcessor(e.st, e.dir)) // another core's worker
	if m, _ := e.st.Media(context.Background(), id); m.State != store.MediaReady {
		t.Fatalf("after the restart: %q, want ready", m.State)
	}
}

// TestScannerFindsSignatureAcrossReads pins the overlap in contains: a signature that starts in
// one 64 KiB read and ends in the next must still be found.
func TestScannerFindsSignatureAcrossReads(t *testing.T) {
	sig := []byte("EICAR-STANDARD-ANTIVIRUS-TEST-FILE")
	for _, at := range []int{0, 64<<10 - 5, 64 << 10, 200000} {
		data := append(bytes.Repeat([]byte("."), at), sig...)
		path := filepath.Join(t.TempDir(), "f")
		os.WriteFile(path, data, 0o600)
		if ok, err := contains(path, sig); err != nil || !ok {
			t.Errorf("signature at %d not found (%v)", at, err)
		}
	}
}

// getJSON GETs path as user and decodes a 2xx answer into out.
func (e *env) getJSON(user, path string, out any) {
	e.t.Helper()
	resp, body := e.do(user, http.MethodGet, path, nil, nil)
	if resp.StatusCode >= 300 {
		e.t.Fatalf("GET %s = %d", path, resp.StatusCode)
	}
	if err := json.Unmarshal(body, out); err != nil {
		e.t.Fatal(err)
	}
}

// TestProcessorRunDrivesSagaUntilCancelled: the long-running loop every core starts. With no
// one calling Once by hand, an uploaded file must end up ready with a preview, and Run must
// return when its context is cancelled (a core that cannot stop would hang its shutdown).
func TestProcessorRunDrivesSagaUntilCancelled(t *testing.T) {
	e := newEnv(t)
	id := e.upload("alice", bytes.Repeat([]byte("run "), 3000))
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { NewProcessor(e.st, e.dir).Run(ctx); close(done) }()
	testenv.Eventually(t, 5*time.Second, "media ready", func() bool {
		m, err := e.st.Media(context.Background(), id)
		return err == nil && m.State == store.MediaReady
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

// TestMissingChunkErrorNamesTheChunk: the text is what lands in the core's log when a lost
// rename leaves a chunk row without its file; it must say which chunk.
func TestMissingChunkErrorNamesTheChunk(t *testing.T) {
	if got := (&missingChunkError{n: 12}).Error(); !strings.Contains(got, "12") {
		t.Fatalf("message %q does not name chunk 12", got)
	}
}

// TestStoreFailureAnswers503Retry: when Postgres is unusable a request must get 503 "retry"
// (the client resends), never a 200 or a 500 that the client would treat as final.
func TestStoreFailureAnswers503Retry(t *testing.T) {
	e := newEnv(t)
	e.st.Close()
	resp, body := e.do("alice", http.MethodGet, "/media/00000000-0000-0000-0000-000000000000/status", nil, nil)
	var em proto.ErrorMsg
	json.Unmarshal(body, &em)
	if resp.StatusCode != http.StatusServiceUnavailable || em.Code != proto.CodeRetry {
		t.Fatalf("status with the store down = %d %q, want 503 retry", resp.StatusCode, em.Code)
	}
}
