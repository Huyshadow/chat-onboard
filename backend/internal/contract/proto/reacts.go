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
	// Parts are the files of this version by part name; always an object, {} when there are none.
	Parts map[string]ReactPart `json:"parts"`
}

// ReactPart is one file of a react: GET /media/<media_id> serves the bytes; the client checks
// them against SHA256 and Bytes.
type ReactPart struct {
	MediaID string `json:"media_id"`
	SHA256  string `json:"sha256"`
	Bytes   int64  `json:"bytes"`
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

// GET /reacts/log?conv=&since=&limit= (spec 2026-12-03-react-log-design): the react log of one chat, the
// rows after a cursor, on the core's public mux with the same Bearer device token. It replaces POST
// /reacts/pull, which answered counts by reaction_rev: the server keeps no counts now, a client sums the
// rows it reads. since is the seq of the last row the client applied (default 0); limit is at most
// ReactLogMaxLimit (default and cap). A malformed conv, since or limit is 400; every other answer is 200
// with a status:
//
//	OK                rows in seq order after since; last_seq is the seq of the last row (the next
//	                  since), or since when there are none; more says the page was cut at limit
//	RESYNC_REQUIRED   since is below the chat's prune watermark (retention deleted rows the client
//	                  never read; a since of 0 on a chat that was never pruned is OK): no rows; the
//	                  client marks the chat's counts stale and reads again from log_start_seq - 1;
//	                  last_seq is the newest row
//	FORBIDDEN         the caller is not an active member of the chat
//
// log_start_seq is the oldest seq the log keeps for the chat: the watermark + 1 after a prune, else its
// first row (last_seq + 1 when it has no rows).
// Seqs of one chat increase but have holes: a seq is txid * 4096 + the row's place in its transaction, so
// the numbers of one chat jump between transactions. They stay below 2^53 while the txid is below 2^41.

// Statuses of the log answer.
const (
	ReactLogOK        = "OK"
	ReactLogResync    = "RESYNC_REQUIRED" // since is older than the react log keeps
	ReactLogForbidden = "FORBIDDEN"       // the caller is not an active member of the chat
)

// ReactLogMaxLimit is the most rows one read returns, and the default limit.
const ReactLogMaxLimit = 500

// ReactLogRow is one op of one user on one message. Op is "add" (amount 1) or "clear" (amount: how many
// taps of Key it removed; 0 is a no-op that is still a row). Key is the emoji; a clear that found nothing
// to remove has an empty one.
type ReactLogRow struct {
	Seq    int64     `json:"seq"`
	Msg    int64     `json:"msg"`
	User   string    `json:"user"`
	Key    string    `json:"key"`
	Op     string    `json:"op"`
	Amount int64     `json:"amount"`
	At     time.Time `json:"at"`
	// ClientReactID is present only for rows from the requesting device with an ID of at most 64 bytes.
	ClientReactID string `json:"client_react_id,omitempty"`
}

// ReactLogResponse answers GET /reacts/log. Rows is never null.
type ReactLogResponse struct {
	Status      string        `json:"status"`
	Rows        []ReactLogRow `json:"rows"`
	LastSeq     int64         `json:"last_seq"`
	LogStartSeq int64         `json:"log_start_seq"`
	More        bool          `json:"more"`
}
