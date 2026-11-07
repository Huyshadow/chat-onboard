package filesystem_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/huydang/backend/internal/core/adapters/filesystem"
	appmedia "github.com/huydang/backend/internal/core/application/media"
)

// file returns n deterministic bytes.
func file(n int) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(i * 7)
	}
	return b
}

func hexSum(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// TestFinishedFileNeverReplaced (review 3, #4): a second `complete` that assembles different
// bytes (the owner re-PUT a chunk in between) must not overwrite or delete a finished file.
func TestFinishedFileNeverReplaced(t *testing.T) {
	dir := t.TempDir()
	blobs := filesystem.NewBlobs(dir)
	data := file(100)
	const id = "0192f000-0000-4000-8000-000000000001"
	accept := func(got string) bool { return got == hexSum(data) }
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(filepath.Join(dir, id, "chunks"), 0o755))
	must(os.WriteFile(filepath.Join(dir, id, "chunks", "0"), data, 0o644))
	must(blobs.Assemble(context.Background(), id, 1, accept))
	// The racing call: same upload, different chunk bytes on disk.
	must(os.WriteFile(filepath.Join(dir, id, "chunks", "0"), file(101)[1:], 0o644))
	if err := blobs.Assemble(context.Background(), id, 1, accept); !errors.Is(err, appmedia.ErrHashMismatch) {
		t.Fatalf("second assemble err = %v, want ErrHashMismatch", err)
	}
	got, err := os.ReadFile(filepath.Join(dir, id, "data"))
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("finished file changed or vanished: err %v", err)
	}
}
