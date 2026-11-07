package store

import appmedia "github.com/huydang/backend/internal/core/application/media"

// The media repository moved to core/adapters/postgres (promoted onto Store through the embedded
// Pool); its types and errors live in core/application/media. These aliases keep the legacy
// consumers compiling until R7 deletes this package.

// Media is what Postgres knows about one upload (ZL-M3).
type Media = appmedia.Media

// The media errors, with the messages they have always had.
var (
	ErrNoMedia       = appmedia.ErrNoMedia
	ErrSizeMismatch  = appmedia.ErrSizeMismatch
	ErrMediaUnusable = appmedia.ErrMediaUnusable
	ErrMediaComplete = appmedia.ErrMediaComplete
)
