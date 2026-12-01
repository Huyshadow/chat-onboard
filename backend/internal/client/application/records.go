package application

import "github.com/huydang/backend/internal/domain/chat"

// PendingMessage is one message typed but not yet ACKed: every field of the SEND frame it will
// become, so a resend after a crash or reconnect carries exactly the same bytes (same client_msg_id,
// dev_seq, incarnation and, for an encrypted conversation, the same ciphertext).
type PendingMessage struct {
	ConvID      int64
	ClientMsgID string
	Body        string
	DevSeq      int64
	Inc         string
	Attachment  *chat.Attachment
	Kind        string
	RefSeq      int64
	Sealed      []byte
}

// StateSnapshot is the persistent part of State: what a StateStore reads and writes. A nil Outbox
// and an empty one are different on purpose; the file adapter keeps them apart so a legacy file
// written with "outbox":null is written back as it was.
type StateSnapshot struct {
	Cursors map[int64]int64
	Outbox  []PendingMessage
	DevSeqs map[int64]int64
	Inc     string
	Pts     int64 // v5: the device's position in its user's update log
}
