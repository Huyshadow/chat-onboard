package reaction

import (
	"fmt"
	"time"
)

// The pull (POST /reacts/pull, spec §3) as the use case sees it. The HTTP adapter maps these to and
// from the wire types of contract/proto; the strings below are the wire's.

// Queues of a pull, the snapshot mode and the status of a chat's answer.
const (
	PullQueuePriority   = "priority"
	PullQueueBackground = "background"
	PullQueueScheduled  = "scheduled"
	PullModeSnapshot    = "snapshot"
	PullChatLogExpired  = "LOG_EXPIRED" // since is older than the react log keeps: take a snapshot
	PullChatForbidden   = "FORBIDDEN"   // the caller is not an active member of the chat
)

// LogRetention is how long react_ops (the react log) is kept; a delta older than that is LOG_EXPIRED.
const LogRetention = 7 * 24 * time.Hour

// Pull limits, each a bad request when exceeded: chats per call, chats per snapshot call, messages
// per chat in a request, and a snapshot's max.
const (
	PullMaxChats         = 20
	PullMaxSnapshotChats = 2
	PullMaxMsgs          = 200
	SnapshotMax          = 200
)

// PullKnown is a message the client holds and the reaction_rev it holds it at (0: nothing yet).
type PullKnown struct{ Msg, Rev int64 }

// PullChat asks for one chat. Since (a delta) is the synced_at of the client's last sync of the chat;
// Max (a snapshot) is how many of the newest messages to look at, SnapshotMax when 0. Active marks the
// chat on screen (the server treats it like any other).
type PullChat struct {
	Conv   int64
	Active bool
	Since  *time.Time
	Max    int
	Msgs   []PullKnown
	After  int64
	Anchor *time.Time
}

// PullRequest is one pull: the queue it comes from (informational), the mode and the chats.
type PullRequest struct {
	Queue string
	Mode  string
	Chats []PullChat
}

// Valid checks the request against the limits; the error says which rule it broke.
func (r PullRequest) Valid() error {
	switch r.Queue {
	case "", PullQueuePriority, PullQueueBackground, PullQueueScheduled:
	default:
		return fmt.Errorf("queue %q", r.Queue)
	}
	snapshot := false
	switch r.Mode {
	case "":
	case PullModeSnapshot:
		snapshot = true
	default:
		return fmt.Errorf("mode %q", r.Mode)
	}
	if n := len(r.Chats); n == 0 || n > PullMaxChats || (snapshot && n > PullMaxSnapshotChats) {
		return fmt.Errorf("%d chats", n)
	}
	seen := map[int64]bool{}
	for _, c := range r.Chats {
		if c.Conv <= 0 || seen[c.Conv] || c.Max < 0 || c.Max > SnapshotMax || c.After < 0 || len(c.Msgs) > PullMaxMsgs {
			return fmt.Errorf("chat %d", c.Conv)
		}
		seen[c.Conv] = true
		for _, k := range c.Msgs {
			if k.Msg <= 0 || k.Rev < 0 {
				return fmt.Errorf("chat %d msg %d rev %d", c.Conv, k.Msg, k.Rev)
			}
		}
	}
	return nil
}

// WhoEntry is one reaction row of a message of the caller: who reacted with which emoji, how many
// taps, and when.
type WhoEntry struct {
	User, Emoji string
	Count       int
	ReactedAt   time.Time
}

// PulledMsg is one message's current reactions: rev, the total count per emoji, the emojis the caller
// has with the caller's taps per emoji, and (on the caller's own messages only) the full who list.
// Counts, Mine and MineCounts are never nil.
type PulledMsg struct {
	Msg, Rev   int64
	Counts     map[string]int
	Mine       []string
	MineCounts map[string]int
	Who        []WhoEntry
}

// LatestOnMine is the newest reaction by somebody else on a message the caller sent.
type LatestOnMine struct {
	Msg         int64
	User, Emoji string
	ReactedAt   time.Time
}

// PulledChat is the answer for one chat: Msgs (and LatestOnMine), or only a Status.
type PulledChat struct {
	Conv         int64
	Status       string // "", PullChatLogExpired or PullChatForbidden
	Msgs         []PulledMsg
	LatestOnMine *LatestOnMine
}

// PullResult is the answer to a pull. SyncedAt is the server time read before the data.
type PullResult struct {
	SyncedAt time.Time
	Chats    []PulledChat
}
