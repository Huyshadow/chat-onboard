package proto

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
