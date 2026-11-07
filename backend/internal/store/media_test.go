package store

import (
	"testing"

	"github.com/google/uuid"
)

// newMedia builds a 3-chunk upload owned by alice.
func newMedia(sha string) Media {
	return Media{ID: uuid.NewString(), Owner: "alice", SHA256: sha, Size: 1200, Mime: "image/png", Name: "cat.png", ChunkSize: 512}
}

// must fails the test on error.
func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
