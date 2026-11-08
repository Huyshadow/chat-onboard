// Package media is the media service's use cases (ZL-M3, the artifact's node ⑮ "Media"): files
// and video travel over plain HTTP, never over the chat socket. A chat message only carries a
// reference (an attachment); the bytes are uploaded here first and downloaded from here later.
//
// Why not the socket: a frame is at most 1 MiB, a socket's frames are delivered in order (one
// 200 MiB video would hold every chat message behind it: head-of-line blocking), and the CS's
// per-socket outbox holds 256 frames. Big bytes and small messages need different pipes.
//
// The upload is resumable, in four calls (the HTTP adapter maps them to endpoints):
//
//	Init       {size, sha256, mime, name} → {media_id, chunk_size}
//	PutChunk   chunk n: raw bytes + its sha256           → stored
//	Status     {stored bitmap, size, complete}
//	Complete   whole-file sha256 check                   → {media_id}
//	Download   the file, with Range support at the HTTP edge
//
// Metadata (owner, size, which chunks are stored, complete) is in Postgres behind Repository, so
// every core can serve every request as long as they share the Blobs. Real systems use object
// storage for the bytes.
package media

import (
	"errors"
	"strconv"

	"github.com/huydang/backend/internal/domain/chat"
)

const (
	// ChunkSize is 512 KiB: a failed chunk costs half a megabyte to resend, and per-request
	// overhead is noise next to it. DeskFlow uses the same number.
	ChunkSize = 512 * 1024

	// MaxSize bounds one file. Checked before a single byte is accepted, so a client can't make
	// the server reserve or hash 10 GB.
	MaxSize = 200 << 20
)

// Media is what Postgres knows about one upload (ZL-M3). The bytes themselves live behind Blobs;
// this row says whose they are, how big, and whether they're done.
type Media struct {
	ID        string
	Owner     string
	SHA256    string
	Size      int64
	Mime      string
	Name      string
	ChunkSize int
	Complete  bool
	State     string // ZL-M8 saga: "processing", "ready", or "rejected" (quarantined, never served)
}

// Caller is who is asking: the identity the HTTP adapter verified, never a claim in a body.
type Caller struct{ User, Device string }

// ErrNoMedia means no upload has that id.
var ErrNoMedia = errors.New("store: no such media")

// ErrSizeMismatch means the owner already has an upload with this sha256 but a different size.
// Two files with one sha256 and different sizes can't both be real, so the request is a bug.
var ErrSizeMismatch = errors.New("store: sha256 already uploaded with a different size")

// ErrMediaUnusable means a SEND referenced a file that doesn't exist, isn't complete, or that
// the sender may not read. The three are deliberately one error: telling them apart would let a
// client probe which ids exist. It also matches the domain's chat.ErrAttachmentUnusable, which
// is what the SEND use case tests for (application packages never import each other).
var ErrMediaUnusable error = unusable{}

type unusable struct{}

func (unusable) Error() string { return "store: attachment not usable" }

// Is lets errors.Is(err, chat.ErrAttachmentUnusable) see through to this error.
func (unusable) Is(target error) bool { return target == chat.ErrAttachmentUnusable }

// ErrMediaComplete means the upload finished while a chunk was still arriving: the chunk isn't
// needed any more, and the caller should delete its file.
var ErrMediaComplete = errors.New("store: media already complete")

// What the use cases refuse with; the HTTP adapter maps each to a status.
var (
	ErrBadRequest    = errors.New("media: bad request")
	ErrTooLarge      = errors.New("media: file too large")
	ErrChunkRejected = errors.New("media: chunk length or hash is wrong") // resend just this chunk
	ErrIncomplete    = errors.New("media: upload is not complete")
	ErrHashMismatch  = errors.New("media: whole-file sha256 mismatch")
	ErrChunkBody     = errors.New("media: chunk body unreadable")
)

// MissingChunkError: chunk N has a row but no file (lost rename, or cores not sharing a dir).
type MissingChunkError struct{ N int }

// Error makes MissingChunkError an error.
func (e *MissingChunkError) Error() string {
	return "media: chunk " + strconv.Itoa(e.N) + " file missing"
}

// ChunkCount is how many chunks the file has: ceil(size / chunk_size).
func ChunkCount(m Media) int {
	return int((m.Size + int64(m.ChunkSize) - 1) / int64(m.ChunkSize))
}

// ChunkLen is chunk n's exact length: chunk_size, except the last one, which holds the rest.
func ChunkLen(m Media, n int) int64 {
	return min(int64(m.ChunkSize), m.Size-int64(n)*int64(m.ChunkSize))
}
