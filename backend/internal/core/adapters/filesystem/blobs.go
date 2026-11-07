// Package filesystem keeps the media service's bytes on a local (or shared) directory.
//
// Layout under dir:
//
//	<id>/chunks/<n>   one file per received chunk, until complete
//	<id>/data         the finished file, written once and never changed
//
// Every core must see the same dir. Real systems use object storage for the bytes.
package filesystem

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"

	appmedia "github.com/huydang/backend/internal/core/application/media"
)

// Blobs implements appmedia.Blobs on a directory. It holds no state besides the path.
type Blobs struct{ dir string }

var _ appmedia.Blobs = (*Blobs)(nil)

// NewBlobs builds the store. dir is created on the first upload.
func NewBlobs(dir string) *Blobs { return &Blobs{dir: dir} }

// PutChunk stores chunk n. The order of steps is the whole design:
//
//  1. stream the body to a temp file while hashing it (never more than one chunk in memory, and
//     not even that: it goes straight to disk);
//  2. let the caller refuse it if the length or hash is wrong: the client resends just this chunk;
//  3. fsync, then rename over chunks/<n>. Rename is atomic, so a reader sees the old chunk or
//     the new one, never half of each.
//
// The caller records "n is stored" in Postgres only after this returns. A crash between the
// two costs one resend; the reverse order could claim a chunk that never reached the disk, and
// the upload would fail its final hash with no way to tell which chunk. Sending n twice just
// repeats the same steps with the same bytes: idempotent.
func (b *Blobs) PutChunk(_ context.Context, mediaID string, n int, r io.Reader, limit int64, accept func(written int64, sha256hex string) bool) (bool, error) {
	dir := filepath.Join(b.dir, mediaID, "chunks")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return false, err
	}
	tmp, err := os.CreateTemp(dir, strconv.Itoa(n)+".*.tmp")
	if err != nil {
		return false, err
	}
	defer os.Remove(tmp.Name()) // no-op after a successful rename
	defer tmp.Close()
	h := sha256.New()
	got, err := io.Copy(io.MultiWriter(tmp, h), io.LimitReader(r, limit+1))
	if err != nil {
		return false, appmedia.ErrChunkBody
	}
	if !accept(got, hex.EncodeToString(h.Sum(nil))) {
		return false, nil
	}
	if err := tmp.Sync(); err != nil {
		return false, err
	}
	if err := tmp.Close(); err != nil {
		return false, err
	}
	if err := os.Rename(tmp.Name(), filepath.Join(dir, strconv.Itoa(n))); err != nil {
		return false, err
	}
	// fsync of the file saves its bytes; fsync of the directory saves the NAME. Without it a
	// power cut can undo the rename after MarkChunk committed (review 3, #3). The parent is
	// synced too because the first chunk just created the chunks directory itself.
	if err := syncDirs(dir, filepath.Dir(dir)); err != nil {
		return false, err
	}
	return true, nil
}

// Assemble concatenates chunks 0..chunks-1 into a temp file, hashing as it writes (one read of
// 200 MiB, not two), and publishes it as <id>/data only if accept approves the hash.
//
// Publishing uses a hard link, not a rename (review 3, #4). Rename silently REPLACES an
// existing data file; Link fails if one exists. So the first good assembly is the file forever,
// and a racing call that built different bytes (the owner re-sent a chunk in between) can
// neither overwrite nor delete a file people may already be downloading. Checking the hash
// before publishing, not after, is the other half of the same rule.
func (b *Blobs) Assemble(_ context.Context, mediaID string, chunks int, accept func(sha256hex string) bool) error {
	base := filepath.Join(b.dir, mediaID)
	tmp, err := os.CreateTemp(base, "data.*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	h := sha256.New()
	for n := range chunks {
		err := appendChunk(io.MultiWriter(tmp, h), filepath.Join(base, "chunks", strconv.Itoa(n)))
		if errors.Is(err, fs.ErrNotExist) {
			return &appmedia.MissingChunkError{N: n}
		}
		if err != nil {
			return err
		}
	}
	if !accept(hex.EncodeToString(h.Sum(nil))) {
		return appmedia.ErrHashMismatch
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := os.Link(tmp.Name(), filepath.Join(base, "data")); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	return syncDirs(base)
}

// DropChunks deletes the received chunk files of mediaID.
func (b *Blobs) DropChunks(mediaID string) error {
	return os.RemoveAll(filepath.Join(b.dir, mediaID, "chunks"))
}

// Open opens the finished file and reports its size.
func (b *Blobs) Open(mediaID string) (io.ReadSeekCloser, int64, error) {
	f, err := os.Open(filepath.Join(b.dir, mediaID, "data"))
	if err != nil {
		return nil, 0, err
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, 0, err
	}
	return f, st.Size(), nil
}

// syncDirs fsyncs directories, which is what makes a rename or link inside them durable.
func syncDirs(dirs ...string) error {
	for _, dir := range dirs {
		d, err := os.Open(dir)
		if err != nil {
			return err
		}
		err = d.Sync()
		d.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

// appendChunk copies one chunk file into w.
func appendChunk(w io.Writer, path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = io.Copy(w, f)
	return err
}
