package http

import (
	"bytes"
	"context"
	"fmt"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/platform/auth"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	appmedia "github.com/huydang/backend/internal/core/application/media"
	"github.com/huydang/backend/internal/testenv"
)

// TestUploadResumes: an upload that died after sending chunk 0 resumes by sending ONLY the
// chunks the server's bitmap says are missing, and uploading the same file again sends nothing.
func TestUploadResumes(t *testing.T) {
	ctx := context.Background()
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	var puts atomic.Int32
	failAfter := atomic.Int32{}
	failAfter.Store(1)
	h := corewire.NewMedia(corewire.MediaConfig{Store: st, Dir: t.TempDir()})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			if n := puts.Add(1); failAfter.Load() > 0 && n > failAfter.Load() {
				http.Error(w, "network died", http.StatusServiceUnavailable)
				return
			}
		}
		h.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)

	data := bytes.Repeat([]byte("chat"), (2*appmedia.ChunkSize+100)/4)
	path := filepath.Join(t.TempDir(), "clip.mp4")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := Upload(ctx, srv.URL, "alice", "phone", path); err == nil {
		t.Fatal("upload succeeded although the network died after one chunk")
	}
	puts.Store(0)
	failAfter.Store(0)
	att, err := Upload(ctx, srv.URL, "alice", "phone", path)
	if err != nil {
		t.Fatal(err)
	}
	if got := puts.Load(); got != 2 {
		t.Fatalf("resume sent %d chunks, want 2 (chunk 0 was already stored)", got)
	}
	if att.Name != "clip.mp4" || att.Mime != "video/mp4" || att.Size != int64(len(data)) {
		t.Fatalf("attachment = %+v", att)
	}

	puts.Store(0)
	again, err := Upload(ctx, srv.URL, "alice", "phone", path)
	if err != nil || again.MediaID != att.MediaID || puts.Load() != 0 {
		t.Fatalf("re-upload: id %s (want %s), %d chunks sent (want 0), err %v", again.MediaID, att.MediaID, puts.Load(), err)
	}

	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/media/"+att.MediaID, nil)
	req.Header.Set(proto.HeaderUser, "alice")
	req.Header.Set(proto.HeaderDevice, "phone")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	got, _ := io.ReadAll(resp.Body)
	if !bytes.Equal(got, data) {
		t.Fatalf("downloaded %d bytes, want the original %d", len(got), len(data))
	}
	if !strings.HasPrefix(resp.Header.Get("Content-Type"), "video/mp4") {
		t.Fatalf("Content-Type = %q", resp.Header.Get("Content-Type"))
	}
}

// TestUploadCoreFailover covers a core disappearing at each upload phase (edge ⑮): another
// configured core shares the durable bytes and metadata, so no file or chunk must be lost.
func TestUploadCoreFailover(t *testing.T) {
	for _, phase := range []string{"start", "status", "chunk", "complete"} {
		t.Run(phase, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			st, err := postgres.Open(ctx, testenv.PGURL(t))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(st.Close)
			secret := []byte("upload-failover-secret-1234567890")
			h := corewire.NewMedia(corewire.MediaConfig{Store: st, Dir: t.TempDir(), AuthSecret: secret})
			token := auth.Mint(secret, auth.Claims{Sub: "alice", Dev: "phone", Iss: auth.Issuer, Aud: auth.Audience, Iat: time.Now().Unix(), Exp: time.Now().Add(time.Minute).Unix()})
			var primaryFailed, backupCalls atomic.Int32
			primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				match := phase == "start" && r.URL.Path == "/media" || phase == "status" && strings.HasSuffix(r.URL.Path, "/status") || phase == "chunk" && r.Method == http.MethodPut || phase == "complete" && strings.HasSuffix(r.URL.Path, "/complete")
				if match || primaryFailed.Load() > 0 {
					primaryFailed.Add(1)
					http.Error(w, "core unavailable", 503)
					return
				}
				h.ServeHTTP(w, r)
			}))
			t.Cleanup(primary.Close)
			backup := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { backupCalls.Add(1); h.ServeHTTP(w, r) }))
			t.Cleanup(backup.Close)
			contents := bytes.Repeat([]byte("resumable"), 100000)
			file := filepath.Join(t.TempDir(), "photo.jpg")
			if err := os.WriteFile(file, contents, 0600); err != nil {
				t.Fatal(err)
			}
			att, err := UploadWithToken(ctx, primary.URL, "alice", "phone", token, file, backup.URL)
			if err != nil {
				t.Fatal(err)
			}
			if primaryFailed.Load() == 0 || backupCalls.Load() == 0 {
				t.Fatal("core failure was not exercised")
			}
			row, err := st.Media(ctx, att.MediaID)
			if err != nil || !row.Complete {
				t.Fatalf("upload not durable: %+v %v", row, err)
			}
		})
	}
}

// TestUploadDoesNotFailOverRefusals keeps failover from concealing an authorization refusal:
// only transport failures and transient service errors may try another configured core.
func TestUploadDoesNotFailOverRefusals(t *testing.T) {
	for _, code := range []int{400, 401, 403, 404, 409, 413, 422} {
		t.Run(fmt.Sprint(code), func(t *testing.T) {
			primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(code) }))
			defer primary.Close()
			var calls atomic.Int32
			backup := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1); w.WriteHeader(503) }))
			defer backup.Close()
			file := filepath.Join(t.TempDir(), "file.jpg")
			if err := os.WriteFile(file, []byte("photo"), 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := UploadWithToken(context.Background(), primary.URL, "alice", "phone", "", file, backup.URL); err == nil {
				t.Fatal("refusal accepted")
			}
			if calls.Load() != 0 {
				t.Fatal("refusal was retried against another core")
			}
		})
	}
}
