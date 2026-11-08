package filesystem

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"

	appmedia "github.com/huydang/backend/internal/core/application/media"
)

// PreviewSize is how much of the file the preview derivative keeps.
const PreviewSize = 4 << 10

// Previewer implements appmedia.Previewer: <id>/preview holds the first PreviewSize bytes.
type Previewer struct{ dir string }

var _ appmedia.Previewer = (*Previewer)(nil)

// NewPreviewer builds a previewer over the media directory dir.
func NewPreviewer(dir string) *Previewer { return &Previewer{dir: dir} }

func (p *Previewer) path(id string) string { return filepath.Join(p.dir, id, "preview") }

// Preview writes the first PreviewSize bytes of the file to <id>/preview durably (temp, fsync,
// rename).
func (p *Previewer) Preview(_ context.Context, mediaID string) error {
	return writePreview(filepath.Join(p.dir, mediaID, "data"), p.path(mediaID))
}

// Remove deletes the preview. Removing one that is not there is fine.
func (p *Previewer) Remove(_ context.Context, mediaID string) error {
	if err := os.Remove(p.path(mediaID)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// writePreview writes the first PreviewSize bytes of src to dst durably (temp, fsync, rename).
func writePreview(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := dst + ".tmp"
	out, err := os.Create(tmp)
	if err != nil {
		return err
	}
	if _, err := io.CopyN(out, in, PreviewSize); err != nil && err != io.EOF {
		out.Close()
		return err
	}
	if err := out.Sync(); err != nil {
		out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, dst)
}
