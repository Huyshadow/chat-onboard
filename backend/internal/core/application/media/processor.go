package media

import (
	"context"
	"errors"
	"log/slog"
	"time"
)

// ErrInfected is the scan step's permanent failure: the file matches a malware signature.
var ErrInfected = errors.New("scan: file matches a malware signature")

// JobRunner claims one due job and drives it one step inside a single transaction: the job row
// is locked (FOR UPDATE SKIP LOCKED), run executes the step's effect while the lock is held, and
// the decision it returns is committed with the claim. Several cores' processors therefore share
// the queue without coordination. ErrNoJob when nothing is due.
type JobRunner interface {
	RunJob(ctx context.Context, run func(Job) StepOutcome, compensate func(Job, error) error) error
}

// Scanner looks at a finished file. nil means clean, ErrInfected is permanent, any other error is
// transient (the disk may come back).
type Scanner interface {
	Scan(ctx context.Context, mediaID string) error
}

// Previewer makes and removes the file's preview derivative. Preview is idempotent: running it
// again after a crash leaves the same result. Remove is the compensation: removing a preview that
// does not exist is not an error.
type Previewer interface {
	Preview(ctx context.Context, mediaID string) error
	Remove(ctx context.Context, mediaID string) error
}

// Processor runs the media processing saga (job.go) on every core: claim a due job, run its step
// against the file, let the repository commit the outcome.
type Processor struct {
	jobs JobRunner
	scan Scanner
	prev Previewer
}

// NewProcessor builds a processor over its ports.
func NewProcessor(j JobRunner, s Scanner, p Previewer) *Processor {
	return &Processor{jobs: j, scan: s, prev: p}
}

// Run drives jobs until ctx ends: back to back while there are due jobs, then every 500ms.
// Polling is enough here (a job is seconds of work, not milliseconds of latency).
func (p *Processor) Run(ctx context.Context) {
	for ctx.Err() == nil {
		err := p.Once(ctx)
		switch {
		case errors.Is(err, ErrNoJob):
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
	return p.jobs.RunJob(ctx,
		func(j Job) StepOutcome { return p.step(ctx, j) },
		func(j Job, cause error) error { return p.compensate(ctx, j, cause) })
}

// step runs one saga step. Each is idempotent: running it again after a crash leaves the same
// result (the scan reads; the preview is written to a temp file and renamed over itself).
func (p *Processor) step(ctx context.Context, j Job) StepOutcome {
	switch j.Step {
	case StepScan:
		if err := p.scan.Scan(ctx, j.MediaID); err != nil {
			return StepOutcome{Err: err, Permanent: errors.Is(err, ErrInfected)}
		}
		return StepOutcome{Next: StepPreview}
	case StepPreview:
		if err := p.prev.Preview(ctx, j.MediaID); err != nil {
			return StepOutcome{Err: err}
		}
		return StepOutcome{Next: StepDone}
	}
	return StepOutcome{Err: errors.New("unknown saga step " + j.Step), Permanent: true}
}

// compensate undoes what the saga did: the preview goes; the original stays where it is but its
// row says "rejected", so it is never served or attachable again (quarantine, not deletion: an
// original is evidence, handbook ch05 §5.3). Idempotent: removing a missing preview is fine.
func (p *Processor) compensate(ctx context.Context, j Job, cause error) error {
	slog.Warn("media saga compensating", "media", j.MediaID, "step", j.Step, "cause", cause)
	return p.prev.Remove(ctx, j.MediaID)
}
