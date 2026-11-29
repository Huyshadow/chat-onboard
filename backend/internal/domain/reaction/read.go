package reaction

import "github.com/huydang/backend/internal/domain/chat"

// ReadItem is one message of a REACT_READ (v1/5): I have seen its reactions up to Rev.
type ReadItem struct{ ConvID, ServerID, Rev int64 }

// Valid reports whether the item is well formed; a bad one is a bad request for the whole batch.
func (i ReadItem) Valid() bool { return i.ConvID > 0 && i.ServerID > 0 && i.Rev > 0 }

// ReadResult is the answer to one ReadItem, in the batch's order: where its `react_read` update
// landed in the reader's own log (pts_count 1), or the zero UserPts for an item that was dropped
// (not a member of the chat, or no such message).
type ReadResult struct {
	Item ReadItem
	Pts  chat.UserPts
}
