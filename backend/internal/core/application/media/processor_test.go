package media_test

import (
	"context"
	"errors"
	"testing"

	appmedia "github.com/huydang/backend/internal/core/application/media"
)

// stepRunner runs the callbacks once against a fixed job, like RunJob does, and reports the
// outcome and whether the saga compensated.
type stepRunner struct {
	job         appmedia.Job
	out         appmedia.StepOutcome
	compensated error
}

func (r *stepRunner) RunJob(_ context.Context, run func(appmedia.Job) appmedia.StepOutcome, comp func(appmedia.Job, error) error) error {
	r.out = run(r.job)
	if r.out.Err != nil && (r.out.Permanent) {
		r.compensated = comp(r.job, r.out.Err)
	}
	return nil
}

type fakeScan struct{ err error }

func (f fakeScan) Scan(context.Context, string) error { return f.err }

type fakePreview struct {
	err     error
	removed []string
}

func (f *fakePreview) Preview(context.Context, string) error { return f.err }
func (f *fakePreview) Remove(_ context.Context, id string) error {
	f.removed = append(f.removed, id)
	return nil
}

// TestProcessorMapsStepsToOutcomes: scan → preview → done on success; an infected file is a
// permanent failure (compensation removes the preview); any other scan or preview error is
// transient (retried with backoff); an unknown step is permanent.
func TestProcessorMapsStepsToOutcomes(t *testing.T) {
	boom := errors.New("disk flaky")
	for _, c := range []struct {
		name      string
		step      string
		scan      error
		preview   error
		next      string
		err       error
		permanent bool
	}{
		{"scan ok", appmedia.StepScan, nil, nil, appmedia.StepPreview, nil, false},
		{"infected", appmedia.StepScan, appmedia.ErrInfected, nil, "", appmedia.ErrInfected, true},
		{"scan disk error", appmedia.StepScan, boom, nil, "", boom, false},
		{"preview ok", appmedia.StepPreview, nil, nil, appmedia.StepDone, nil, false},
		{"preview disk error", appmedia.StepPreview, nil, boom, "", boom, false},
		{"unknown step", "transcode", nil, nil, "", nil, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			prev := &fakePreview{err: c.preview}
			r := &stepRunner{job: appmedia.Job{MediaID: "m1", Step: c.step}}
			if err := appmedia.NewProcessor(r, fakeScan{c.scan}, prev).Once(context.Background()); err != nil {
				t.Fatal(err)
			}
			if r.out.Next != c.next || r.out.Permanent != c.permanent || (c.err != nil && !errors.Is(r.out.Err, c.err)) ||
				(c.err == nil && c.name != "unknown step" && r.out.Err != nil) {
				t.Fatalf("outcome %+v, want next %q permanent %v err %v", r.out, c.next, c.permanent, c.err)
			}
			if c.permanent && (len(prev.removed) != 1 || prev.removed[0] != "m1") {
				t.Fatalf("compensation removed %v, want the preview of m1", prev.removed)
			}
		})
	}
}
