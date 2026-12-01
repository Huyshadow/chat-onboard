package chat

// ReceiptState is one member's delivered and read cursors in a conversation, and when read_id
// last moved (ReadAt, ms; 0 if never). All three only go up.
type ReceiptState struct {
	ConvID      int64
	User        string
	DeliveredID int64
	ReadID      int64
	ReadAt      int64
}
