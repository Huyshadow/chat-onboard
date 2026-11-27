package chat

// ReceiptState is one member's delivered and read cursors in a conversation.
type ReceiptState struct {
	ConvID      int64
	User        string
	DeliveredID int64
	ReadID      int64
}
