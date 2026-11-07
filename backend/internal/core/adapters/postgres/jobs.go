package postgres

import (
	"context"
	"errors"
	"time"

	appaudit "github.com/huydang/backend/internal/core/application/audit"
	appmedia "github.com/huydang/backend/internal/core/application/media"
	"github.com/jackc/pgx/v5"
)

var _ appmedia.JobRunner = (*Pool)(nil)

// RunJob claims one due job and drives it one step: run executes the step's effect; on a
// permanent failure (or too many transient ones) compensate undoes what the saga did so far.
// Every decision is committed with the claim, in one transaction. ErrNoJob when nothing is due.
//
// The callbacks run INSIDE the transaction, while the job row is locked: that lock is what keeps
// two cores from advancing one job. Do not turn this into claim-then-release.
func (p *Pool) RunJob(ctx context.Context, run func(appmedia.Job) appmedia.StepOutcome, compensate func(appmedia.Job, error) error) error {
	tx, err := p.pgx.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var j appmedia.Job
	err = tx.QueryRow(ctx,
		`SELECT media_id::text, step, attempts FROM media_jobs
		  WHERE state = 'running' AND next_try <= now()
		  ORDER BY next_try LIMIT 1 FOR UPDATE SKIP LOCKED`).Scan(&j.MediaID, &j.Step, &j.Attempts)
	if errors.Is(err, pgx.ErrNoRows) {
		return appmedia.ErrNoJob
	}
	if err != nil {
		return err
	}
	out := run(j)
	switch {
	case out.Err == nil && out.Next == appmedia.StepDone:
		err = finishJob(ctx, tx, j, appmedia.MediaReady, "done", "", "media.ready")
	case out.Err == nil:
		_, err = tx.Exec(ctx, `UPDATE media_jobs SET step = $2, attempts = 0, last_error = '', updated_at = now()
		                         WHERE media_id = $1`, j.MediaID, out.Next)
	case !out.Permanent && j.Attempts+1 < appmedia.JobMaxAttempts:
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
		err = finishJob(ctx, tx, j, appmedia.MediaRejected, "compensated", out.Err.Error(), "media.reject")
	}
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// finishJob ends the saga: the media's final state, the job's final state, and an audit record,
// all in the job's transaction.
func finishJob(ctx context.Context, tx pgx.Tx, j appmedia.Job, mediaState, jobState, reason, action string) error {
	if _, err := tx.Exec(ctx, `UPDATE media SET state = $2 WHERE id = $1`, j.MediaID, mediaState); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE media_jobs SET state = $2, step = $3, last_error = $4, updated_at = now()
	                             WHERE media_id = $1`, j.MediaID, jobState, appmedia.StepDone, reason); err != nil {
		return err
	}
	outcome := "allow"
	if mediaState == appmedia.MediaRejected {
		outcome = "deny"
	}
	return appendAudit(ctx, tx, appaudit.Event{ActorUser: "system", ActorDevice: "media-saga", Action: action,
		Object: "media/" + j.MediaID, Outcome: outcome})
}

// JobState returns a media's saga row (step, state, attempts, last error), for tests and status.
func (p *Pool) JobState(ctx context.Context, mediaID string) (step, state string, attempts int, lastErr string, err error) {
	err = p.pgx.QueryRow(ctx, `SELECT step, state, attempts, last_error FROM media_jobs WHERE media_id = $1`, mediaID).
		Scan(&step, &state, &attempts, &lastErr)
	return
}
