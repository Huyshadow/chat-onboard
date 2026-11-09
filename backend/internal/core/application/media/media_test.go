package media_test

import (
	"strings"
	"testing"

	appmedia "github.com/huydang/backend/internal/core/application/media"
)

// TestMissingChunkErrorNamesTheChunk: the text is what lands in the core's log when a lost
// rename leaves a chunk row without its file; it must say which chunk.
func TestMissingChunkErrorNamesTheChunk(t *testing.T) {
	if got := (&appmedia.MissingChunkError{N: 12}).Error(); !strings.Contains(got, "12") {
		t.Fatalf("message %q does not name chunk 12", got)
	}
}
