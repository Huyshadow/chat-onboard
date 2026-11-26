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
}

// Reaction is one member's count of one react on a message.
type Reaction struct {
	User     string
	ReactKey string
	Count    int64
}
