package chat

// InboxItem is one row of the sidebar: a conversation, its last seq, how far the user has read,
// and what is unread.
type InboxItem struct{ ConvID, LastSeq, ReadSeq, Unread int64 }

// ReceiptState is one member's delivered and read cursors in a conversation.
type ReceiptState struct {
	ConvID       int64
	User         string
	DeliveredSeq int64
	ReadSeq      int64
}
