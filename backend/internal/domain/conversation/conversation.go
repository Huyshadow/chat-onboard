package conversation

// Conversation identifies a durable chat conversation.
type Conversation struct {
	ID      int64
	Members []string
}
