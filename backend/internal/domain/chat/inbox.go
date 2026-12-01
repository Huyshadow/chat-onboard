package chat

// ReceiptState is one member's delivered and read cursors in a conversation.
type ReceiptState struct {
	ConvID       int64
	User         string
	DeliveredSeq int64
	ReadSeq      int64
}
