// Package reactload reads a react manifest, checks every part file against it, writes the bytes to
// the media store and the rows to the catalogue. `chat reacts load` and the test environment share it.
package reactload

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/domain/reaction"
)

// Store is the catalogue side of a load: the one transaction that writes the rows.
type Store interface {
	UpsertReacts(ctx context.Context, as []reaction.Asset) error
}

// Blobs is the byte side of a load: the part of the media blob store it writes through, so a
// part lands on disk the same durable way an upload does.
type Blobs interface {
	Open(mediaID string) (io.ReadSeekCloser, int64, error)
	PutChunk(ctx context.Context, mediaID string, n int, r io.Reader, limit int64, accept func(written int64, sha256hex string) bool) (stored bool, err error)
	Assemble(ctx context.Context, mediaID string, chunks int, accept func(sha256hex string) bool) error
}

// Load loads one manifest file into st and reports how many reacts it held (split from the CLI so
// tests and the test environment load the same way). Order matters: every part file is read and checked against its manifest
// sha256 and size first (a mismatch loads nothing, not even blobs), then the bytes go to blobs,
// then the one DB transaction. A crash in between leaves orphan files, never a row without bytes.
func Load(ctx context.Context, st Store, blobs Blobs, path string, out io.Writer) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	as, err := reaction.ParseManifest(b)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	files, err := readParts(filepath.Dir(path), as)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	for _, id := range sortedIDs(files) {
		if err := putBlob(ctx, blobs, id, files[id]); err != nil {
			return fmt.Errorf("%s: media %s: %w", path, id, err)
		}
	}
	if err := st.UpsertReacts(ctx, as); err != nil {
		return err
	}
	fmt.Fprintf(out, "loaded %d reacts\n", len(as))
	return nil
}

// partFile is one distinct file to store: the bytes and the hash they must have.
type partFile struct {
	data   []byte
	sha256 string
}

// readParts reads every part file under dir, checks its size and sha256 against the manifest (and
// that it looks like what its part should be), and returns them by media id. Two parts with the
// same bytes are one entry.
func readParts(dir string, as []reaction.Asset) (map[uuid.UUID]partFile, error) {
	files := map[uuid.UUID]partFile{}
	for _, a := range as {
		for name, p := range a.Parts {
			where := fmt.Sprintf("%s v%d part %s (%s)", a.Key, a.Version, name, p.File)
			if _, done := files[p.MediaID]; done {
				continue
			}
			data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(p.File)))
			if err != nil {
				return nil, fmt.Errorf("%s: %w", where, err)
			}
			sum := sha256.Sum256(data)
			switch {
			case int64(len(data)) != p.Bytes:
				return nil, fmt.Errorf("%s: file is %d bytes, manifest says %d", where, len(data), p.Bytes)
			case hex.EncodeToString(sum[:]) != p.SHA256:
				return nil, fmt.Errorf("%s: file sha256 does not match the manifest", where)
			case !looksLike(p.Mime(), data):
				return nil, fmt.Errorf("%s: bytes are not %s", where, p.Mime())
			}
			files[p.MediaID] = partFile{data: data, sha256: p.SHA256}
		}
	}
	return files, nil
}

// looksLike is a cheap format check: PNG and WebP signatures, valid JSON for a Lottie animation.
func looksLike(mime string, b []byte) bool {
	switch mime {
	case "image/png":
		return bytes.HasPrefix(b, []byte("\x89PNG\r\n\x1a\n"))
	case "image/webp":
		return len(b) >= 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WEBP"
	}
	return json.Valid(b)
}

func sortedIDs(m map[uuid.UUID]partFile) []uuid.UUID {
	ids := make([]uuid.UUID, 0, len(m))
	for id := range m {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i].String() < ids[j].String() })
	return ids
}

// putBlob stores f as the whole file of media id through the same durable path an upload uses:
// chunk 0, then Assemble. A file that is already there with the right size is left alone, so a
// rerun writes nothing.
func putBlob(ctx context.Context, blobs Blobs, id uuid.UUID, f partFile) error {
	if r, size, err := blobs.Open(id.String()); err == nil {
		r.Close()
		if size == int64(len(f.data)) {
			return nil
		}
	}
	n := int64(len(f.data))
	stored, err := blobs.PutChunk(ctx, id.String(), 0, bytes.NewReader(f.data), n,
		func(written int64, sum string) bool { return written == n && sum == f.sha256 })
	if err != nil {
		return err
	}
	if !stored {
		return errors.New("chunk refused: length or sha256 differs")
	}
	return blobs.Assemble(ctx, id.String(), 1, func(sum string) bool { return sum == f.sha256 })
}
