package chat

type Attachment struct {
	MediaID string
	Name    string
	Size    int64
	Mime    string
	SHA256  string
}
type NewMessage struct {
	ConvID, ServerID, Epoch                     int64
	Partition                                   int
	SenderUser, SenderDevice, ClientMsgID, Body string
	Attachment                                  *Attachment
	Kind                                        string
	RefSeq                                      int64
	Sealed                                      []byte
}
type Message struct {
	ConvID, ServerID                        int64
	ServerMsgID, Sender, SenderDevice, Body string
	ClientMsgID                             string // the sender's id for it (v6, Ruling R12)
	TS                                      int64
	Attachment                              *Attachment
	Kind                                    string
	RefSeq                                  int64
	Recalled                                bool
	Sealed                                  []byte
	// EventSeq (ZL-M9) is the number of this message's message_created row in the conversation's
	// observation_events log. The outbox is keyed by it, so delivery completion names it.
	EventSeq int64
	// The message's reacts (MR-1), read with history so a client that missed the events still
	// shows them: every member's count per react, and the revision they are at.
	Reactions        []Reaction
	ReactionRevision int64
	// Pts (v1, spec §6.1) is where this message landed in each member's update log, by user id:
	// the pts the write ended at and how many it took (one range per user per write, spec §10 F2b).
	// The core pushes each member their own entry; it is not part of the message on the wire.
	// A duplicate returns the original write's entries (empty if they were pruned).
	Pts map[string]UserPts
}

// MaxBatch is the most messages one SEND_BATCH may carry (spec §6.1). A batch's pts range per
// member is therefore at most MaxBatch long, which bounds the range lookups in the log.
const MaxBatch = 12

// ItemStatus is the verdict on one message of a batch (spec §6.1: OK / DUP / REJECTED).
type ItemStatus string

const (
	ItemOK       ItemStatus = "ok"       // written now
	ItemDup      ItemStatus = "dup"      // written before: Msg is the original, with its server_id and pts
	ItemRejected ItemStatus = "rejected" // refused alone (Code says why); the rest of the batch still commits
)

// Codes of a rejected item (spec §10 R3).
const (
	RejectIDReused           = "id_reused"           // the client_msg_id names another conv or other content (F3)
	RejectNotAllowed         = "not_allowed"         // a recall the rules refuse
	RejectAttachmentUnusable = "attachment_unusable" // the attachment is not the sender's, or not ready
	RejectForbidden          = "forbidden"           // the sender is not a member: every item of the batch
	RejectBadRequest         = "bad_request"         // plaintext into an E2EE conversation: every item
	RejectUserDisabled       = "user_disabled"       // the sender's account is disabled: every item
	RejectDeviceRevoked      = "device_revoked"      // the sender's device is revoked: every item
)

// BatchItem is the outcome of one message of AppendBatch, in the batch's order. Msg is set for
// ok and dup; its Pts holds this one message's pts per member (PtsCount 1): a batch takes one
// range per member, and the item at server_id sid sits at range end − (last server_id − sid).
type BatchItem struct {
	Msg    Message
	Status ItemStatus
	Code   string
}

// UserPts is one user's position after a write to their update log (Telegram-style pts): Pts is
// the END of the range the write took, PtsCount its length, so the range is
// (Pts-PtsCount, Pts]. A client at Pts-PtsCount applies it; further behind, it has a gap.
type UserPts struct{ Pts, PtsCount int64 }

// MaxGroupMembers is the most active members a conversation may have (user decision, 26 Nov,
// spec §8.13). conv_members_admit enforces it in Postgres; a message writes at most this many
// update-log rows.
const MaxGroupMembers = 50

// Reaction is one member's count of one react on a message.
type Reaction struct {
	User     string
	ReactKey string
	Count    int64
}
