package store

import (
	"context"
	"errors"
	"time"

	appmedia "github.com/huydang/backend/internal/core/application/media"
	"github.com/jackc/pgx/v5"
)

// The media processing saga (ZL-M8, handbook ch11 §11.6 "multi-service workflows: 2PC vs saga";
// design drill 1). After an upload completes, three steps run: scan → preview → done. Each is a
// LOCAL transaction: the job row is locked (FOR UPDATE SKIP LOCKED, so any core's worker can take
// any job and none takes one twice), the step runs, and the step it leads to is written in the
// same transaction. There is no transaction around the whole workflow, unlike 2PC: if a step
// fails for good, the steps already done are undone by a compensation, and the state the user
// sees (media.state) is always one of processing / ready / rejected.
//
// A crash between a step's effect (a file written) and its COMMIT leaves the job at that step,
// so the step runs again. Steps must therefore be idempotent, which is the price of not holding
// a distributed lock across them.

// The saga's vocabulary now lives in core/application/media (job.go); the aliases keep RunJob and
// its callers unchanged until R6b moves them too.

// Saga steps, in order. StepDone is not a step to run: reaching it finishes the saga.
const (
	StepScan    = appmedia.StepScan
	StepPreview = appmedia.StepPreview
	StepDone    = appmedia.StepDone
)

// Media states (media.state).
const (
	MediaProcessing = appmedia.MediaProcessing
	MediaReady      = appmedia.MediaReady
	MediaRejected   = appmedia.MediaRejected
)

// JobMaxAttempts is how often a step may fail transiently before the saga compensates.
const JobMaxAttempts = appmedia.JobMaxAttempts

// Job is one saga instance: which media, which step runs next, how often it has failed.
type Job = appmedia.Job

// StepOutcome is what running one step produced.
type StepOutcome = appmedia.StepOutcome

// ErrNoJob means no job is due.
var ErrNoJob = appmedia.ErrNoJob

// RunJob claims one due job and drives it one step: run executes the step's effect; on a
// permanent failure (or too many transient ones) compensate undoes what the saga did so far.
// Every decision is committed with the claim, in one transaction. ErrNoJob when nothing is due.
func (s *Store) RunJob(ctx context.Context, run func(Job) StepOutcome, compensate func(Job, error) error) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var j Job
	err = tx.QueryRow(ctx,
		`SELECT media_id::text, step, attempts FROM media_jobs
		  WHERE state = 'running' AND next_try <= now()
		  ORDER BY next_try LIMIT 1 FOR UPDATE SKIP LOCKED`).Scan(&j.MediaID, &j.Step, &j.Attempts)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNoJob
	}
	if err != nil {
		return err
	}
	out := run(j)
	switch {
	case out.Err == nil && out.Next == StepDone:
		err = finishJob(ctx, tx, j, MediaReady, "done", "", "media.ready")
	case out.Err == nil:
		_, err = tx.Exec(ctx, `UPDATE media_jobs SET step = $2, attempts = 0, last_error = '', updated_at = now()
		                         WHERE media_id = $1`, j.MediaID, out.Next)
	case !out.Permanent && j.Attempts+1 < JobMaxAttempts:
		backoff := time.Duration(1<<j.Attempts) * time.Second
		_, err = tx.Exec(ctx, `UPDATE media_jobs SET attempts = attempts + 1, last_error = $2,
		                           next_try = now() + make_interval(secs => $3), updated_at = now()
		                         WHERE media_id = $1`, j.MediaID, out.Err.Error(), backoff.Seconds())
	default:
		if cerr := compensate(j, out.Err); cerr != nil {
			// The compensation failed (disk error): try the whole step again later. Compensations
			// are idempotent too, so running one twice is harmless.
			_, err = tx.Exec(ctx, `UPDATE media_jobs SET attempts = attempts + 1, last_error = $2,
			                           next_try = now() + interval '5 seconds', updated_at = now()
			                         WHERE media_id = $1`, j.MediaID, "compensation: "+cerr.Error())
			break
		}
		err = finishJob(ctx, tx, j, MediaRejected, "compensated", out.Err.Error(), "media.reject")
	}
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// finishJob ends the saga: the media's final state, the job's final state, and an audit record,
// all in the job's transaction.
func finishJob(ctx context.Context, tx pgx.Tx, j Job, mediaState, jobState, reason, action string) error {
	if _, err := tx.Exec(ctx, `UPDATE media SET state = $2 WHERE id = $1`, j.MediaID, mediaState); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE media_jobs SET state = $2, step = $3, last_error = $4, updated_at = now()
	                             WHERE media_id = $1`, j.MediaID, jobState, StepDone, reason); err != nil {
		return err
	}
	outcome := "allow"
	if mediaState == MediaRejected {
		outcome = "deny"
	}
	return appendAudit(ctx, tx, AuditEvent{ActorUser: "system", ActorDevice: "media-saga", Action: action,
		Object: "media/" + j.MediaID, Outcome: outcome})
}

// JobState returns a media's saga row (step, state, attempts, last error), for tests and status.
func (s *Store) JobState(ctx context.Context, mediaID string) (step, state string, attempts int, lastErr string, err error) {
	err = s.pool.QueryRow(ctx, `SELECT step, state, attempts, last_error FROM media_jobs WHERE media_id = $1`, mediaID).
		Scan(&step, &state, &attempts, &lastErr)
	return
}
