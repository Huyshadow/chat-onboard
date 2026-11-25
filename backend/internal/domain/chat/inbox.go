package chat

// InboxItem is one row of the sidebar: a conversation, its newest message, how far the user has
// read (a server_id), and how many messages after that (capped by the reader).
type InboxItem struct{ ConvID, LastServerID, ReadID, Unread int64 }

// ReceiptState is one member's delivered and read cursors in a conversation: the highest
// server_id on any of their devices / read on any of them. Both only go up.
type ReceiptState struct {
	ConvID      int64
	User        string
	DeliveredID int64
	ReadID      int64
}
