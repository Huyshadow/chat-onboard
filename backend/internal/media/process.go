// Package media runs the media processing saga (ZL-M8): after an upload completes, every core's
// processor scans and previews the file. The upload and download paths moved to
// core/application/media; this package leaves in R6b.
package media

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"github.com/huydang/backend/internal/store"
)

// eicar is the industry-standard antivirus test signature: harmless text every scanner flags.
// The scan step looks for it, which makes "a file the saga must reject" easy to produce in a demo:
//
//	printf 'X5O!P%%@AP[4\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*' > eicar.txt
var eicar = []byte("EICAR-STANDARD-ANTIVIRUS-TEST-FILE")

// errInfected is the scan step's permanent failure.
var errInfected = errors.New("scan: file matches a malware signature")

// previewSize is how much of the file the preview derivative keeps.
const previewSize = 4 << 10

// Processor runs the media processing saga (ZL-M8, store/jobs.go) on every core: claim a due
// job, run its step against the file on disk, let the store commit the outcome. Several cores'
// processors share the queue without coordination (SKIP LOCKED), like the outbox sweepers.
type Processor struct {
	st  *store.Store
	dir string

	// afterEffect, when set, runs after a step's effect and before its commit: the crash point a
	// test uses to prove that a step that already did its work runs again safely.
	afterEffect func()
}

// NewProcessor builds a processor over the media directory dir.
func NewProcessor(st *store.Store, dir string) *Processor { return &Processor{st: st, dir: dir} }

// Run drives jobs until ctx ends: back to back while there are due jobs, then every 500ms.
// Polling is enough here (a job is seconds of work, not milliseconds of latency).
func (p *Processor) Run(ctx context.Context) {
	for ctx.Err() == nil {
		err := p.Once(ctx)
		switch {
		case errors.Is(err, store.ErrNoJob):
		case err != nil && ctx.Err() == nil:
			slog.Warn("media saga step failed; it will be retried", "err", err)
		default:
			continue
		}
		select {
		case <-ctx.Done():
		case <-time.After(500 * time.Millisecond):
		}
	}
}

// Once runs at most one step of one job.
func (p *Processor) Once(ctx context.Context) error {
	return p.st.RunJob(ctx, p.step, p.compensate)
}

// step runs one saga step. Each is idempotent: running it again after a crash leaves the same
// result (the scan reads; the preview is written to a temp file and renamed over itself).
func (p *Processor) step(j store.Job) store.StepOutcome {
	defer func() {
		if p.afterEffect != nil {
			p.afterEffect()
		}
	}()
	data := filepath.Join(p.dir, j.MediaID, "data")
	switch j.Step {
	case store.StepScan:
		infected, err := contains(data, eicar)
		if err != nil {
			return store.StepOutcome{Err: err} // transient: the disk may come back
		}
		if infected {
			return store.StepOutcome{Err: errInfected, Permanent: true}
		}
		return store.StepOutcome{Next: store.StepPreview}
	case store.StepPreview:
		if err := writePreview(data, p.preview(j.MediaID)); err != nil {
			return store.StepOutcome{Err: err}
		}
		return store.StepOutcome{Next: store.StepDone}
	}
	return store.StepOutcome{Err: errors.New("unknown saga step " + j.Step), Permanent: true}
}

// compensate undoes what the saga did: the preview goes; the original stays on disk but its row
// says "rejected", so it is never served or attachable again (quarantine, not deletion: an
// original is evidence, handbook ch05 §5.3). Idempotent: removing a missing preview is fine.
func (p *Processor) compensate(j store.Job, cause error) error {
	slog.Warn("media saga compensating", "media", j.MediaID, "step", j.Step, "cause", cause)
	if err := os.Remove(p.preview(j.MediaID)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// preview is the derivative's path.
func (p *Processor) preview(id string) string { return filepath.Join(p.dir, id, "preview") }

// contains reports whether the file at path contains sig, reading it in chunks that overlap by
// len(sig)-1 bytes so a signature split across two reads is still found.
func contains(path string, sig []byte) (bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer f.Close()
	buf := make([]byte, 64<<10)
	carry := 0
	for {
		n, err := f.Read(buf[carry:])
		if bytes.Contains(buf[:carry+n], sig) {
			return true, nil
		}
		if err == io.EOF {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		keep := min(len(sig)-1, carry+n)
		copy(buf, buf[carry+n-keep:carry+n])
		carry = keep
	}
}

// writePreview writes the first previewSize bytes of src to dst durably (temp, fsync, rename).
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
	if _, err := io.CopyN(out, in, previewSize); err != nil && err != io.EOF {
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
