package media

import "errors"

type Job struct {
	MediaID  string
	Step     string
	Attempts int
}
type StepOutcome struct {
	Next      string
	Err       error
	Permanent bool
}

var ErrNoJob = errors.New("media: no job")

const (
	StepScan        = "scan"
	StepPreview     = "preview"
	StepDone        = "done"
	StateProcessing = "processing"
	StateReady      = "ready"
	StateRejected   = "rejected"
	JobMaxAttempts  = 5
)
