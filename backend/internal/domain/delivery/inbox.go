package delivery

type InboxItem struct{ ConvID, LastSeq, ReadSeq, Unread int64 }
