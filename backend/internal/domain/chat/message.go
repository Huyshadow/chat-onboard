package chat

type Attachment struct {
	MediaID string
	Name    string
	Size    int64
	Mime    string
	SHA256  string
}

// NewMessage is one message as a client sent it, before the server gave it a server_id.
// RefServerID is set on a recall: the message it withdraws.
type NewMessage struct {
	ConvID                                      int64
	SenderUser, SenderDevice, ClientMsgID, Body string
	Attachment                                  *Attachment
	Kind                                        string
	RefServerID                                 int64
	Sealed                                      []byte
}

// Message is one committed message. ServerID is its Snowflake (internal/platform/snowflake): it
// orders the conversation and nothing else. TS is the commit time in unix ms (the Snowflake's ms).
// ClientMsgID travels with it so every device, the sender's own included, keys the row by it.
type Message struct {
	ConvID, ServerID                        int64
	ClientMsgID, Sender, SenderDevice, Body string
	TS                                      int64
	Attachment                              *Attachment
	Kind                                    string
	RefServerID                             int64
	Recalled                                bool
	Sealed                                  []byte
	// The message's reacts (MR-1), read with history so a device that loads older messages shows
	// them: every member's count per react, and the rev they are at.
	Reactions        []Reaction
	ReactionRevision int64
}

// Reaction is one member's count of one react on a message.
type Reaction struct {
	User     string
	ReactKey string
	Count    int64
}
