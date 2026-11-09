package media

import "errors"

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

// Saga steps, in order. StepDone is not a step to run: reaching it finishes the saga.
const (
	StepScan    = "scan"
	StepPreview = "preview"
	StepDone    = "done"
)

// Media states (media.state).
const (
	MediaProcessing = "processing"
	MediaReady      = "ready"
	MediaRejected   = "rejected"
)

// JobMaxAttempts is how often a step may fail transiently before the saga compensates.
const JobMaxAttempts = 5

// Job is one saga instance: which media, which step runs next, how often it has failed.
type Job struct {
	MediaID  string
	Step     string
	Attempts int
}

// StepOutcome is what running one step produced: the next step on success, or an error that is
// Permanent (compensate now, retrying can't help: a virus stays a virus) or transient (retry
// with backoff, then compensate after JobMaxAttempts).
type StepOutcome struct {
	Next      string
	Err       error
	Permanent bool
}

// ErrNoJob means no job is due.
var ErrNoJob = errors.New("store: no media job due")
