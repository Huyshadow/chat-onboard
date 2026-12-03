package proto

import "time"

// The v1 react catalogue and custom reacts over HTTP (spec §6.5, §8.14), on the core's public mux
// beside /difference and /media, with the same Bearer device token:
//
//	GET    /reacts?since_rev=&keys=   ReactCatalogue: builtins + mine (+ asked-for keys I can see)
//	GET    /reacts/{key}              CatalogueReact, 404 when the caller cannot see it
//	POST   /reacts/custom             CustomReactRequest → CustomReactResult (200 ready / 422 rejected)
//	DELETE /reacts/{key}              204; the owner's react is marked deleted
//
// The bytes travel through the chunked media upload first (POST /media with purpose "react").

// MaxReactBytes caps one custom react file (the user decided 10 MB, 26 Nov). POST /media with
// purpose "react" refuses a larger size before any byte is sent.
const MaxReactBytes = 10 << 20

// MaxReactStillBytes caps the client-rendered still of a Lottie react (Ruling R4).
const MaxReactStillBytes = 1 << 20

// MediaPurposeReact is POST /media's purpose for a custom react's file.
const MediaPurposeReact = "react"

// Custom react rejection reasons (CustomReactResult.Error).
const (
	ReactErrBadFormat = "bad_format"
	ReactErrTooBig    = "too_big"
)

// Custom react statuses (CustomReactResult.Status).
const (
	ReactStatusReady    = "ready"
	ReactStatusRejected = "rejected"
)

// CatalogueReact is one react as the catalogue shows it: its newest version. OwnerID is null for a
// builtin. Rev is +1 on every replace (re-download). StaticPath and AnimationPath are relative to
// the client's asset root; a custom react's are "media/<media_id>" (GET /media/<media_id>).
type CatalogueReact struct {
	ReactKey      string  `json:"react_key"`
	ReactID       string  `json:"react_id"`
	Name          string  `json:"name"`
	OwnerID       *string `json:"owner_id"`
	Rev           int     `json:"rev"`
	Deleted       bool    `json:"deleted"`
	Renderer      string  `json:"renderer"`
	StaticPath    string  `json:"static_path"`
	AnimationPath *string `json:"animation_path"`
	SHA256        string  `json:"sha256"`
}

// ReactCatalogue answers GET /reacts. Rev is the cursor for the next call's since_rev.
type ReactCatalogue struct {
	Reacts []CatalogueReact `json:"reacts"`
	Rev    int64            `json:"rev"`
}

// CustomReactRequest makes a react of an uploaded (complete) media file of the caller.
// ReplacesKey set = replace that react of mine (rev + 1). StillMediaID is required for Lottie:
// the client renders frame 0 to a PNG and uploads it as its own media.
type CustomReactRequest struct {
	MediaID      string `json:"media_id"`
	Name         string `json:"name"`
	ReplacesKey  string `json:"replaces_key,omitempty"`
	StillMediaID string `json:"still_media_id,omitempty"`
}

// CustomReactResult answers POST /reacts/custom: ready with the react, or rejected with a reason.
type CustomReactResult struct {
	Status   string          `json:"status"`
	ReactKey string          `json:"react_key,omitempty"`
	Rev      int             `json:"rev,omitempty"`
	React    *CatalogueReact `json:"react,omitempty"`
	Error    string          `json:"error,omitempty"`
}

// POST /reacts/pull (protocol v10, spec §3): the receiver's and the scheduled sync's way to learn the
// reactions of messages by reaction_rev, on the core's public mux with the same Bearer device token.
// One request shape for every variant (plan P1); one response shape.
//
//	dirty ids   {chats:[{conv, msgs:[{msg, rev}]}]}
//	priority    {queue:"priority",   chats:[{conv, active?, msgs}]}
//	background  {queue:"background", chats:[{conv, since, msgs}]}
//	delta       {queue:"scheduled",  chats:[{conv, since, msgs}]}
//	snapshot    {queue:"scheduled", mode:"snapshot", chats:[{conv, max}]}
//
// Only messages with a newer rev than the one sent come back. A delta (since) also returns the
// messages changed since that are not in msgs.

// Pull queues (ReactPullRequest.Queue) and the snapshot mode.
const (
	PullQueuePriority   = "priority"
	PullQueueBackground = "background"
	PullQueueScheduled  = "scheduled"
	PullModeSnapshot    = "snapshot"
)

// Statuses of the pull answer: the call's (OK) and a chat's (PulledChat.Status).
const (
	ReactPullOK        = "OK"
	PullChatLogExpired = "LOG_EXPIRED" // since is older than the react log keeps: take a snapshot
	PullChatForbidden  = "FORBIDDEN"   // the caller is not an active member of the chat
)

// PullKnown is a message the client holds and the reaction_rev it holds it at (0: no reactions yet).
type PullKnown struct {
	Msg int64 `json:"msg"`
	Rev int64 `json:"rev"`
}

// PullChat asks for one chat. Since (a delta) is the synced_at of the client's last sync of the chat;
// Max (a snapshot) is how many of the newest messages to look at, SnapshotMax when 0. Active marks the
// chat on screen (the server treats it like any other).
type PullChat struct {
	Conv   int64       `json:"conv"`
	Active bool        `json:"active,omitempty"`
	Since  *time.Time  `json:"since,omitempty"`
	Max    int         `json:"max,omitempty"`
	Msgs   []PullKnown `json:"msgs"`
	After  int64       `json:"after,omitempty"`
	Anchor *time.Time  `json:"anchor,omitempty"`
}

// ReactPullRequest is the body of POST /reacts/pull.
type ReactPullRequest struct {
	Queue    string     `json:"queue,omitempty"` // priority | background | scheduled
	Mode     string     `json:"mode,omitempty"`  // snapshot
	Chats    []PullChat `json:"chats"`
	MaxBytes int        `json:"max_bytes,omitempty"`
}

// WhoEntry is one reaction row of a message of the caller: who reacted with which emoji, how many
// taps, and when.
type WhoEntry struct {
	User      string    `json:"user"`
	Emoji     string    `json:"emoji"`
	Count     int       `json:"count,omitempty"`
	ReactedAt time.Time `json:"reacted_at"`
}

// PulledMsg is one message's current reactions: rev, the total count per emoji, the emojis the caller
// has with the caller's own taps per emoji (mine_counts), and (on the caller's own messages only) the
// full who list.
type PulledMsg struct {
	Msg        int64          `json:"msg"`
	Rev        int64          `json:"rev"`
	Counts     map[string]int `json:"counts"`
	Mine       []string       `json:"mine"`
	MineCounts map[string]int `json:"mine_counts,omitempty"`
	Who        []WhoEntry     `json:"who,omitempty"`
}

// LatestOnMine is the newest reaction by somebody else on a message of the caller's (the chat list's
// "reacted at"), among the chat's newest 200 messages only.
type LatestOnMine struct {
	Msg       int64     `json:"msg"`
	User      string    `json:"user"`
	Emoji     string    `json:"emoji"`
	ReactedAt time.Time `json:"reacted_at"`
}

// PulledChat is the answer for one chat: msgs (and latest_on_mine), or only a status.
type PulledChat struct {
	Conv         int64         `json:"conv"`
	Status       string        `json:"status,omitempty"` // LOG_EXPIRED | FORBIDDEN
	Msgs         []PulledMsg   `json:"msgs,omitempty"`
	LatestOnMine *LatestOnMine `json:"latest_on_mine,omitempty"`
	NextAfter    int64         `json:"next_after,omitempty"`
}

// ReactPullResponse answers POST /reacts/pull. SyncedAt is the server's time read before the data:
// the client stores it as the chat's last sync and sends it as `since` next time.
type ReactPullResponse struct {
	Status   string       `json:"status"` // OK
	SyncedAt time.Time    `json:"synced_at"`
	Chats    []PulledChat `json:"chats"`
}
