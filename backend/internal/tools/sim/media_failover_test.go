package sim

import (
	"bytes"
	"context"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/huydang/backend/cmd/chat/corewire"
	clienthttp "github.com/huydang/backend/internal/client/adapters/http"
	"github.com/huydang/backend/internal/testenv"
)

// TestRecipientMediaFailover opens real durable media through another configured core when
// the selected one is unavailable. A membership refusal stays final instead of probing peers.
func TestRecipientMediaFailover(t *testing.T) {
	for _, code := range []int{http.StatusServiceUnavailable, http.StatusNotFound} {
		t.Run(http.StatusText(code), func(t *testing.T) {
			st, err := postgres.Open(context.Background(), testenv.PGURL(t))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(st.Close)
			h := corewire.NewMedia(corewire.MediaConfig{Store: st, Dir: t.TempDir()})
			var served atomic.Int32
			backup := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { served.Add(1); h.ServeHTTP(w, r) }))
			t.Cleanup(backup.Close)
			primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(code) }))
			t.Cleanup(primary.Close)
			file := filepath.Join(t.TempDir(), "photo.jpg")
			if err := os.WriteFile(file, bytes.Repeat([]byte("x"), 65536), 0600); err != nil {
				t.Fatal(err)
			}
			att, err := clienthttp.Upload(context.Background(), backup.URL, "alice", "sim", file)
			if err != nil {
				t.Fatal(err)
			}
			served.Store(0)
			r := &runner{cfg: Config{Cores: []string{backup.URL, primary.URL}}, counts: map[string]int64{}, rec: newRecorder()}
			u := &user{r: r, name: "alice"}
			u.openFile(att.MediaID)
			if code == http.StatusServiceUnavailable {
				if r.counts["media_gets"] != 1 || r.counts["media_get_failed"] != 0 || served.Load() != 1 {
					t.Fatalf("read did not fail over: counts=%v backup=%d", r.counts, served.Load())
				}
			} else if r.counts["media_get_failed"] != 1 || served.Load() != 0 {
				t.Fatalf("refusal retried: counts=%v backup=%d", r.counts, served.Load())
			}
		})
	}
}
