package application

import "github.com/huydang/backend/internal/domain/chat"

// PendingMessage is one message typed but not yet ACKed: every field of the SEND_BATCH item it will
// become, so a resend after a crash or reconnect carries exactly the same bytes (same client_msg_id
// and, for an encrypted conversation, the same ciphertext). v6 has no dev_seq: one batch in flight
// per conversation keeps the order.
type PendingMessage struct {
	ConvID      int64
	ClientMsgID string
	Body        string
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
	Pts     int64 // v5: the device's position in its user's update log
}
