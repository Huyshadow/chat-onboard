package postgres_test

import (
	"context"
	"errors"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
	appmedia "github.com/huydang/backend/internal/core/application/media"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// completedMedia returns a media id whose upload is complete, i.e. whose saga job exists at scan.
func completedMedia(t *testing.T, st *postgres.Pool, sha string) string {
	t.Helper()
	ctx := context.Background()
	m, err := st.CreateMedia(ctx, appmedia.Media{ID: uuid.NewString(), Owner: "alice", SHA256: sha, Size: 1200,
		Mime: "image/png", Name: "cat.png", ChunkSize: 512})
	must(t, err)
	must(t, st.CompleteMedia(ctx, m.ID))
	return m.ID
}

func mediaState(t *testing.T, st *postgres.Pool, id string) string {
	t.Helper()
	m, err := st.Media(context.Background(), id)
	must(t, err)
	return m.State
}

// TestRunJobAdvancesAndFinishes: a successful step moves the job to the next step with attempts
// reset; the final step (StepDone) finishes the saga in the same transaction: media ready, job
// done, a media.ready audit row. With no job due RunJob says ErrNoJob instead of blocking.
func TestRunJobAdvancesAndFinishes(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	id := completedMedia(t, st, "j1")
	never := func(appmedia.Job, error) error { t.Fatal("compensate ran on a successful saga"); return nil }

	must(t, st.RunJob(ctx, func(j appmedia.Job) appmedia.StepOutcome {
		if j.MediaID != id || j.Step != appmedia.StepScan {
			t.Errorf("first job %+v, want %s at scan", j, id)
		}
		return appmedia.StepOutcome{Next: appmedia.StepPreview}
	}, never))
	if step, state, att, _, _ := st.JobState(ctx, id); step != appmedia.StepPreview || state != "running" || att != 0 {
		t.Fatalf("after scan: %s/%s attempts %d, want preview/running/0", step, state, att)
	}
	must(t, st.RunJob(ctx, func(appmedia.Job) appmedia.StepOutcome { return appmedia.StepOutcome{Next: appmedia.StepDone} }, never))
	if step, state, _, _, _ := st.JobState(ctx, id); step != appmedia.StepDone || state != "done" {
		t.Fatalf("after the last step: %s/%s, want done/done", step, state)
	}
	if got := mediaState(t, st, id); got != appmedia.MediaReady {
		t.Fatalf("media state %q, want ready", got)
	}
	tail, err := st.AuditTail(ctx, 1)
	if err != nil || len(tail) != 1 || tail[0].Action != "media.ready" || tail[0].Outcome != "allow" {
		t.Fatalf("audit %+v (%v), want media.ready allow", tail, err)
	}
	if err := st.RunJob(ctx, func(appmedia.Job) appmedia.StepOutcome { t.Fatal("ran with no job"); return appmedia.StepOutcome{} }, never); !errors.Is(err, appmedia.ErrNoJob) {
		t.Fatalf("RunJob with nothing due = %v, want ErrNoJob", err)
	}
}

// TestRunJobRetriesTransientThenCompensates: a transient failure is retried with backoff
// (attempts+1, not due again at once, media still processing); after JobMaxAttempts the saga
// gives up and compensates exactly once: media rejected, job compensated, media.reject deny.
func TestRunJobRetriesTransientThenCompensates(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	id := completedMedia(t, st, "j2")
	boom := errors.New("disk flaky")
	fail := func(appmedia.Job) appmedia.StepOutcome { return appmedia.StepOutcome{Err: boom} }
	compensated := 0
	comp := func(j appmedia.Job, cause error) error {
		compensated++
		if !errors.Is(cause, boom) {
			t.Errorf("compensate cause %v, want the step's error", cause)
		}
		return nil
	}
	must(t, st.RunJob(ctx, fail, comp))
	step, state, att, lastErr, _ := st.JobState(ctx, id)
	if step != appmedia.StepScan || state != "running" || att != 1 || lastErr != "disk flaky" || compensated != 0 {
		t.Fatalf("after one transient failure: %s/%s attempts %d %q compensated %d", step, state, att, lastErr, compensated)
	}
	if err := st.RunJob(ctx, fail, comp); !errors.Is(err, appmedia.ErrNoJob) {
		t.Fatalf("a backed-off job was claimed again at once: %v", err)
	}
	pg, err := pgx.Connect(ctx, testenv.URL(t))
	must(t, err)
	defer pg.Close(ctx)
	for range appmedia.JobMaxAttempts {
		if _, err := pg.Exec(ctx, `UPDATE media_jobs SET next_try = now()`); err != nil {
			t.Fatal(err)
		}
		if _, state, _, _, _ := st.JobState(ctx, id); state != "running" {
			break
		}
		must(t, st.RunJob(ctx, fail, comp))
	}
	if _, state, _, _, _ := st.JobState(ctx, id); state != "compensated" || compensated != 1 {
		t.Fatalf("job state %q, compensated %d; want compensated once", state, compensated)
	}
	if got := mediaState(t, st, id); got != appmedia.MediaRejected {
		t.Fatalf("media %q, want rejected", got)
	}
	if tail, _ := st.AuditTail(ctx, 1); len(tail) != 1 || tail[0].Action != "media.reject" || tail[0].Outcome != "deny" {
		t.Fatalf("audit %+v, want media.reject deny", tail)
	}
}

// TestRunJobPermanentFailureAndFailedCompensation: a permanent failure compensates at once. If
// the compensation itself fails (disk error) nothing is finished: the media stays processing and
// the job is pushed 5s out with the reason recorded, so a later pass undoes it again.
func TestRunJobPermanentFailureAndFailedCompensation(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	id := completedMedia(t, st, "j3")
	perm := func(appmedia.Job) appmedia.StepOutcome {
		return appmedia.StepOutcome{Err: errors.New("virus"), Permanent: true}
	}
	must(t, st.RunJob(ctx, perm, func(appmedia.Job, error) error { return errors.New("disk full") }))
	_, state, att, lastErr, _ := st.JobState(ctx, id)
	if state != "running" || att != 1 || !strings.Contains(lastErr, "compensation: disk full") || mediaState(t, st, id) != appmedia.MediaProcessing {
		t.Fatalf("failed compensation: state %q attempts %d %q media %q", state, att, lastErr, mediaState(t, st, id))
	}
	pg, err := pgx.Connect(ctx, testenv.URL(t))
	must(t, err)
	defer pg.Close(ctx)
	var later bool
	if err := pg.QueryRow(ctx, `SELECT next_try > now() FROM media_jobs`).Scan(&later); err != nil || !later {
		t.Fatalf("next_try pushed later = %v (%v), want true", later, err)
	}
	if _, err := pg.Exec(ctx, `UPDATE media_jobs SET next_try = now()`); err != nil {
		t.Fatal(err)
	}
	must(t, st.RunJob(ctx, perm, func(appmedia.Job, error) error { return nil }))
	if _, state, _, lastErr, _ := st.JobState(ctx, id); state != "compensated" || lastErr != "virus" {
		t.Fatalf("second pass: %q %q, want compensated with the original cause", state, lastErr)
	}
}

// TestJobStateUnknownMedia: asking for a media with no saga row is an error, not a zero value
// that a status page would show as a real "" step.
func TestJobStateUnknownMedia(t *testing.T) {
	st := openStore(t)
	if _, _, _, _, err := st.JobState(context.Background(), "00000000-0000-0000-0000-000000000000"); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("JobState of unknown media = %v, want ErrNoRows", err)
	}
}

// TestCompleteMediaAndJobCreationRollbackTogether: the saga's job is created in the same
// transaction that marks the upload complete. A trigger on media_jobs that raises makes the
// insert fail; afterwards CompleteMedia reports the error, the media is still incomplete (and
// its chunk row is still there) and no job exists.
func TestCompleteMediaAndJobCreationRollbackTogether(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	m, err := st.CreateMedia(ctx, appmedia.Media{ID: uuid.NewString(), Owner: "alice", SHA256: "r1", Size: 1200,
		Mime: "image/png", Name: "cat.png", ChunkSize: 512})
	must(t, err)
	must(t, st.MarkChunk(ctx, m.ID, 0))
	pg, err := pgx.Connect(ctx, testenv.URL(t))
	must(t, err)
	defer pg.Close(ctx)
	for _, q := range []string{
		`CREATE OR REPLACE FUNCTION chat_test_fail_job() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'injected'; END$$`,
		`DROP TRIGGER IF EXISTS chat_test_fail_job ON media_jobs`,
		`CREATE TRIGGER chat_test_fail_job BEFORE INSERT ON media_jobs FOR EACH ROW EXECUTE FUNCTION chat_test_fail_job()`,
	} {
		if _, err := pg.Exec(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	// The database is shared with every later test: leave no trigger behind, even on failure.
	t.Cleanup(func() {
		c, err := pgx.Connect(ctx, testenv.URL(t))
		if err != nil {
			return
		}
		defer c.Close(ctx)
		c.Exec(ctx, `DROP TRIGGER IF EXISTS chat_test_fail_job ON media_jobs`)
		c.Exec(ctx, `DROP FUNCTION IF EXISTS chat_test_fail_job()`)
	})
	if err := st.CompleteMedia(ctx, m.ID); err == nil {
		t.Fatal("CompleteMedia succeeded although the job insert fails")
	}
	got, err := st.Media(ctx, m.ID)
	must(t, err)
	if got.Complete || got.State == appmedia.MediaProcessing {
		t.Fatalf("after the rollback: complete=%v state=%q, want an unfinished upload that never entered the saga", got.Complete, got.State)
	}
	if chunks, _ := st.Chunks(ctx, m.ID); len(chunks) != 1 {
		t.Fatalf("chunk rows after the rollback = %v, want the one chunk still recorded", chunks)
	}
	var jobs int
	if err := pg.QueryRow(ctx, `SELECT count(*) FROM media_jobs`).Scan(&jobs); err != nil || jobs != 0 {
		t.Fatalf("job rows = %d (%v), want none", jobs, err)
	}
}

// TestConcurrentProcessorsCannotAdvanceSameJob: two workers call RunJob against one due job and
// both are inside the transaction at the same time (the first callback blocks until the second
// call has returned). Exactly one callback runs; the other worker sees ErrNoJob, because
// SKIP LOCKED hides the locked row from it.
func TestConcurrentProcessorsCannotAdvanceSameJob(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	completedMedia(t, st, "c1")
	held, release := make(chan struct{}), make(chan struct{})
	var runs int
	var mu sync.Mutex
	first := make(chan error, 1)
	go func() {
		first <- st.RunJob(ctx, func(appmedia.Job) appmedia.StepOutcome {
			mu.Lock()
			runs++
			mu.Unlock()
			close(held) // the row is locked now
			<-release
			return appmedia.StepOutcome{Next: appmedia.StepPreview}
		}, func(appmedia.Job, error) error { return nil })
	}()
	<-held
	err := st.RunJob(ctx, func(appmedia.Job) appmedia.StepOutcome {
		mu.Lock()
		runs++
		mu.Unlock()
		return appmedia.StepOutcome{Next: appmedia.StepPreview}
	}, func(appmedia.Job, error) error { return nil })
	if !errors.Is(err, appmedia.ErrNoJob) {
		t.Fatalf("second worker while the first holds the job = %v, want ErrNoJob", err)
	}
	close(release)
	if err := <-first; err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if runs != 1 {
		t.Fatalf("callbacks run = %d, want exactly 1", runs)
	}
}
