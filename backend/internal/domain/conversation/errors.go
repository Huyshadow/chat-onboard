package conversation

import "errors"

// ErrFenced means the writer's lease epoch is older than one already used for this
// partition: a newer Sequencer owns it now. The caller must stop writing for that partition.
var ErrFenced = errors.New("store: fenced by a newer epoch")
