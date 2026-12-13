package media

import (
	"context"
	"io"
)

// Repository is the media metadata in Postgres.
type Repository interface {
	CreateMedia(ctx context.Context, m Media) (Media, error)
	Media(ctx context.Context, id string) (Media, error)
	MarkChunk(ctx context.Context, id string, n int) error
	ForgetChunks(ctx context.Context, id string, ns ...int) error
	Chunks(ctx context.Context, id string) ([]int, error)
	CompleteMedia(ctx context.Context, id string) error // also creates the job, one transaction
	CanReadMedia(ctx context.Context, id, user string) (bool, error)
	// IsReactPart reports whether the media is listed in some react's parts (the download brake's scope).
	IsReactPart(ctx context.Context, id string) (bool, error)
}

// Blobs is where the bytes live. Callers never pass a path; the adapter owns the directory.
//
// Layout (filesystem adapter), under its dir:
//
//	<id>/chunks/<n>   one file per received chunk, until complete
//	<id>/data         the finished file, written once and never changed
type Blobs interface {
	// PutChunk streams r (at most limit bytes) into chunk n of mediaID while hashing it, and asks
	// accept whether the length and sha256 are right BEFORE the chunk becomes visible. Only if
	// accept says yes is the chunk made durable (file fsync, atomic rename, directory fsync) and
	// stored is true. A body that cannot be read is ErrChunkBody.
	PutChunk(ctx context.Context, mediaID string, n int, r io.Reader, limit int64, accept func(written int64, sha256hex string) bool) (stored bool, err error)

	// Assemble concatenates chunks 0..chunks-1 into the final file, hashing as it writes, and
	// publishes it as the file's data only if accept(sha256hex) says the hash is right. The first
	// good assembly is the file forever. A chunk whose file is gone is *MissingChunkError; a hash
	// accept refused is ErrHashMismatch.
	Assemble(ctx context.Context, mediaID string, chunks int, accept func(sha256hex string) bool) error

	// DropChunks deletes the received chunk files of mediaID (garbage once complete, or wrong).
	DropChunks(mediaID string) error

	// Open opens the finished file for serving, with its size.
	Open(mediaID string) (io.ReadSeekCloser, int64, error)
}

// AuditEvent is one access decision, refusals included.
type AuditEvent struct {
	ActorUser, ActorDevice string
	Action, Object         string
	Outcome                string // "allow" or "deny"
}

// Auditor records access decisions in the append-only audit trail.
type Auditor interface {
	Audit(ctx context.Context, ev AuditEvent) error
}
