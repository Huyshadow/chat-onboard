package store

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// completedMedia returns a media id whose upload is complete, i.e. whose saga job exists at scan.
func completedMedia(t *testing.T, st *Store, sha string) string {
	t.Helper()
	ctx := context.Background()
	m, err := st.CreateMedia(ctx, newMedia(sha))
	must(t, err)
	must(t, st.CompleteMedia(ctx, m.ID))
	return m.ID
}

func mediaState(t *testing.T, st *Store, id string) string {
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
	st := open(t)
	id := completedMedia(t, st, "j1")
	never := func(Job, error) error { t.Fatal("compensate ran on a successful saga"); return nil }

	must(t, st.RunJob(ctx, func(j Job) StepOutcome {
		if j.MediaID != id || j.Step != StepScan {
			t.Errorf("first job %+v, want %s at scan", j, id)
		}
		return StepOutcome{Next: StepPreview}
	}, never))
	if step, state, att, _, _ := st.JobState(ctx, id); step != StepPreview || state != "running" || att != 0 {
		t.Fatalf("after scan: %s/%s attempts %d, want preview/running/0", step, state, att)
	}
	must(t, st.RunJob(ctx, func(Job) StepOutcome { return StepOutcome{Next: StepDone} }, never))
	if step, state, _, _, _ := st.JobState(ctx, id); step != StepDone || state != "done" {
		t.Fatalf("after the last step: %s/%s, want done/done", step, state)
	}
	if got := mediaState(t, st, id); got != MediaReady {
		t.Fatalf("media state %q, want ready", got)
	}
	tail, err := st.AuditTail(ctx, 1)
	if err != nil || len(tail) != 1 || tail[0].Action != "media.ready" || tail[0].Outcome != "allow" {
		t.Fatalf("audit %+v (%v), want media.ready allow", tail, err)
	}
	if err := st.RunJob(ctx, func(Job) StepOutcome { t.Fatal("ran with no job"); return StepOutcome{} }, never); !errors.Is(err, ErrNoJob) {
		t.Fatalf("RunJob with nothing due = %v, want ErrNoJob", err)
	}
}

// TestRunJobRetriesTransientThenCompensates: a transient failure is retried with backoff
// (attempts+1, not due again at once, media still processing); after JobMaxAttempts the saga
// gives up and compensates exactly once: media rejected, job compensated, media.reject deny.
func TestRunJobRetriesTransientThenCompensates(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	id := completedMedia(t, st, "j2")
	boom := errors.New("disk flaky")
	fail := func(Job) StepOutcome { return StepOutcome{Err: boom} }
	compensated := 0
	comp := func(j Job, cause error) error {
		compensated++
		if !errors.Is(cause, boom) {
			t.Errorf("compensate cause %v, want the step's error", cause)
		}
		return nil
	}
	must(t, st.RunJob(ctx, fail, comp))
	step, state, att, lastErr, _ := st.JobState(ctx, id)
	if step != StepScan || state != "running" || att != 1 || lastErr != "disk flaky" || compensated != 0 {
		t.Fatalf("after one transient failure: %s/%s attempts %d %q compensated %d", step, state, att, lastErr, compensated)
	}
	if err := st.RunJob(ctx, fail, comp); !errors.Is(err, ErrNoJob) {
		t.Fatalf("a backed-off job was claimed again at once: %v", err)
	}
	pg, err := pgx.Connect(ctx, testenv.URL(t))
	must(t, err)
	defer pg.Close(ctx)
	for range JobMaxAttempts {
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
	if got := mediaState(t, st, id); got != MediaRejected {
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
	st := open(t)
	id := completedMedia(t, st, "j3")
	perm := func(Job) StepOutcome { return StepOutcome{Err: errors.New("virus"), Permanent: true} }
	must(t, st.RunJob(ctx, perm, func(Job, error) error { return errors.New("disk full") }))
	_, state, att, lastErr, _ := st.JobState(ctx, id)
	if state != "running" || att != 1 || !strings.Contains(lastErr, "compensation: disk full") || mediaState(t, st, id) != MediaProcessing {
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
	must(t, st.RunJob(ctx, perm, func(Job, error) error { return nil }))
	if _, state, _, lastErr, _ := st.JobState(ctx, id); state != "compensated" || lastErr != "virus" {
		t.Fatalf("second pass: %q %q, want compensated with the original cause", state, lastErr)
	}
}

// TestJobStateUnknownMedia: asking for a media with no saga row is an error, not a zero value
// that a status page would show as a real "" step.
func TestJobStateUnknownMedia(t *testing.T) {
	st := open(t)
	if _, _, _, _, err := st.JobState(context.Background(), "00000000-0000-0000-0000-000000000000"); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("JobState of unknown media = %v, want ErrNoRows", err)
	}
}

// TestOutOfOrderErrorMessage: the text carries the dev_seq the client must resume from.
func TestOutOfOrderErrorMessage(t *testing.T) {
	if got := (&OutOfOrderError{Expect: 7}).Error(); !strings.Contains(got, "7") {
		t.Fatalf("message %q does not name the expected dev_seq", got)
	}
}

// TestDevicesListsWithoutPopping: Devices (the safety-number input) returns every published
// device of the user in device order, never another user's, and must not consume prekeys.
func TestDevicesListsWithoutPopping(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	publish(t, st, "bob", "pc", 3)
	publish(t, st, "bob", "phone", 2)
	publish(t, st, "alice", "phone", 1)
	devs, err := st.Devices(ctx, "bob")
	if err != nil || len(devs) != 2 || devs[0].Device != "pc" || devs[1].Device != "phone" || devs[0].User != "bob" {
		t.Fatalf("Devices(bob) = %+v (%v), want pc then phone", devs, err)
	}
	if string(devs[0].IKSig) != "sig-pc" || devs[0].SPKID != 1 {
		t.Fatalf("device keys not round-tripped: %+v", devs[0])
	}
	if n, _ := st.PreKeyCount(ctx, "bob", "pc"); n != 3 {
		t.Fatalf("Devices consumed prekeys: %d left, want 3", n)
	}
	if none, err := st.Devices(ctx, "nobody"); err != nil || len(none) != 0 {
		t.Fatalf("Devices(nobody) = %+v (%v), want empty", none, err)
	}
}

// TestMigrateIsIdempotent: `chat migrate` is rerun on every deploy; running it over a database
// with data must neither fail nor touch the rows.
func TestMigrateIsIdempotent(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "m-1")); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		must(t, st.Migrate(ctx))
	}
	if max, _ := st.MaxSeq(ctx, 1); max != 1 {
		t.Fatalf("max seq %d after migrate, want 1", max)
	}
	if ok, _ := st.IsMember(ctx, 1, "alice"); !ok {
		t.Fatal("seed membership lost after migrate")
	}
}

// TestDoneOutboxDeletesOnlyThatRow: a successful fan-out removes its own outbox row and nothing
// else; a second call (the sweeper got there first) is a harmless no-op.
func TestDoneOutboxDeletesOnlyThatRow(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	for i, id := range []string{"d-1", "d-2"} {
		if _, _, err := st.Append(ctx, msg(int64(i+1), 1, id)); err != nil {
			t.Fatal(err)
		}
	}
	count := func() (n int) {
		pg, err := pgx.Connect(ctx, testenv.URL(t))
		must(t, err)
		defer pg.Close(ctx)
		must(t, pg.QueryRow(ctx, `SELECT count(*) FROM outbox WHERE conv_id = 1`).Scan(&n))
		return
	}
	if count() != 2 {
		t.Fatalf("outbox has %d rows after two appends, want 2", count())
	}
	must(t, st.DoneOutbox(ctx, 1, 1))
	must(t, st.DoneOutbox(ctx, 1, 1))
	if count() != 1 {
		t.Fatalf("outbox has %d rows after DoneOutbox(1,1), want 1", count())
	}
}
