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
	DevSeq                                      int64
	Inc                                         string
	Attachment                                  *Attachment
	Kind                                        string
	RefSeq                                      int64
	Sealed                                      []byte
}
type Message struct {
	ConvID, ServerID                        int64
	ServerMsgID, Sender, SenderDevice, Body string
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
