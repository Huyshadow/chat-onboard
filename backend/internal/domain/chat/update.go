package chat

// Update is one entry of a user's update log (v1, spec §6.1) joined with the current state it
// names (the log stores no payload, spec §10 F2d). Message is set for the message and recall
// kinds, Conv for conv / member_add / member_remove, Read for read (v1/3); either is nil when that
// row is gone. ServerID is the message's server_id, the join/leave point of a membership update,
// or the up_to of my READ. Rev is the reaction_revision a `react` update was written at, or the
// rev a `react_read` update says I had seen (0 for every other kind); React is the react payload
// (v1/4, F2d, §8.8), ReactRead the react_read one (v1/5).
type Update struct {
	Pts, PtsCount int64
	Kind          string
	ConvID        int64
	ServerID      int64
	Rev           int64
	Message       *Message
	Conv          *ConvInfo
	Read          *ReadInfo
	React         *ReactUpdate
	ReactRead     *ReactReadInfo
}

// ReactReadInfo is a react_read update's payload (v1/5): the message and the reaction_rev the
// reader had seen. It is stored in the log row itself (server_id, rev), so a join adds nothing.
type ReactReadInfo struct{ ServerID, Rev int64 }

// ReactUpdate is a react update's payload (v1/4, spec §8.8): the message's FULL reaction set (every
// member's count per react) at Rev, so a client replaces its rows as a whole when Rev is newer.
// Op is the tap that wrote it, which lets the tapping client match its own overlay by
// client_react_id (D1); it is nil when the react_ops row is gone.
type ReactUpdate struct {
	ServerID, Rev int64
	Rows          []Reaction
	Op            *ReactOpInfo
}

// ReactOpInfo is who tapped what, as react_ops recorded it.
type ReactOpInfo struct {
	User, Device, ClientReactID, ReactKey, Op, Effect string
	Rev                                               int64
}

// ReactPush is one react update on its way to every device of every member: the update, and each
// member's own pts for it (a react update is one row per member in their log, pts_count 1).
type ReactPush struct {
	ConvID int64
	React  ReactUpdate
	Pts    map[string]UserPts
}

// ReadInfo is a read update's payload (v1/3, F2d): my read_id in the conversation now (it only
// goes up, so a later READ's value is fine for an earlier row) and when it last moved, in ms.
type ReadInfo struct{ UpTo, ReadAt int64 }

// ConvInfo is a conversation as a client needs it to create or refresh its row: kind, the group's
// own title (nil for a direct chat or an untitled group) and the active members.
type ConvInfo struct {
	ConvID  int64
	Kind    string
	Title   *string
	Members []string
}

// ConvHead is one conversation of a too-far snapshot: its last server_id, the user's read cursor
// in it, and LastTS, the time (Unix ms) of its last message (0 when it has none). server_id is a
// per-conversation count, so recency is LastTS (the client prefetches the most recent chats).
type ConvHead struct{ ConvID, LastServerID, ReadID, LastTS int64 }

// TooFar is the snapshot a client too far behind rebuilds from (spec §10 F6, §11 D2): the user's
// current pts and every conversation they are an active member of.
type TooFar struct {
	Pts   int64
	Convs []ConvHead
}

// DifferencePage is what the update log answers for one getDifference call, before receipts are
// added: either TooFar, or the updates after the asked pts (at most the asked limit; More says
// the log has more). Pts is the user's current pts.
type DifferencePage struct {
	Pts     int64
	Updates []Update
	More    bool
	TooFar  *TooFar
}

// Difference is one getDifference answer: a page of updates (Pts is the last one's, or the
// current pts when there is none) or TooFar, plus the other members' receipt state in the
// conversations the page touches (spec §10 F2a/G12).
type Difference struct {
	Updates  []Update
	Pts      int64
	More     bool
	TooFar   *TooFar
	Receipts []ReceiptState
}

// History is one page of a conversation's messages, oldest first, plus the other members'
// receipt state on the first (newest) page.
type History struct {
	ConvID   int64
	Messages []Message
	Receipts []ReceiptState
}

// The update kinds a message write takes in each member's log (user_updates.kind). A recall is
// its own kind (spec §8.9).
const (
	UpdateMessage = "message"
	UpdateRecall  = "recall"
	UpdateRead    = "read"  // my own READ (v1/3), in my log only
	UpdateReact   = "react" // one applied tap (v1/4): the message's full reaction set at its rev
	// UpdateReactRead is my own REACT_READ (v1/5), in my log only: the rev I have seen of a message.
	UpdateReactRead = "react_read"
)

// UpdateKindOf is the log kind of a message of the given message kind.
func UpdateKindOf(messageKind string) string {
	if messageKind == "recall" {
		return UpdateRecall
	}
	return UpdateMessage
}

// UpdateFor is m as one user's update: at that user's pts in m.Pts, ok false when the user's
// log holds no entry for m (not a member when it was written, or the row was pruned).
func UpdateFor(m Message, user string) (Update, bool) {
	p, ok := m.Pts[user]
	if !ok || p.Pts <= 0 {
		return Update{}, false
	}
	msg := m
	return Update{Pts: p.Pts, PtsCount: p.PtsCount, Kind: UpdateKindOf(m.Kind), ConvID: m.ConvID,
		ServerID: m.ServerID, Message: &msg}, true
}
