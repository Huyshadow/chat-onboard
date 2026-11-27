package media

import (
	"context"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"mime"
	"strings"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/domain/chat"
)

// UploadService is the resumable upload: Init, PutChunk, Status, Complete. It owns the policy
// (limits, hashes, the order of "bytes first, then the row") and nothing about HTTP or disks.
type UploadService struct {
	repo  Repository
	blobs Blobs
}

// NewUploadService builds the use case over its ports.
func NewUploadService(repo Repository, blobs Blobs) *UploadService {
	return &UploadService{repo: repo, blobs: blobs}
}

// InitInput is what a client declares before sending any byte.
type InitInput struct {
	Size   int64
	SHA256 string
	Mime   string
	Name   string
	// Purpose "react" (v1/5) caps the file at MaxReactSize; "" is a plain attachment (MaxSize).
	Purpose string
}

// PurposeReact is InitInput.Purpose for a custom react's file.
const PurposeReact = "react"

// MaxReactSize caps a custom react file (the user decided 10 MB on 26 Nov; proto.MaxReactBytes).
const MaxReactSize = 10 << 20

// Init starts an upload, or returns the existing one for the same file (content addressing,
// see Repository.CreateMedia). The size limit is enforced here, before any bytes move: a
// bounded request is cheap to refuse and expensive to accept.
func (u *UploadService) Init(ctx context.Context, c Caller, in InitInput) (Media, error) {
	if in.Size <= 0 || !isSHA256(in.SHA256) || !chat.ValidFileName(in.Name) || in.Name == "" || !validMime(in.Mime) {
		return Media{}, ErrBadRequest
	}
	if in.Purpose != "" && in.Purpose != PurposeReact {
		return Media{}, ErrBadRequest
	}
	if in.Size > MaxSize || (in.Purpose == PurposeReact && in.Size > MaxReactSize) {
		return Media{}, ErrTooLarge
	}
	return u.repo.CreateMedia(ctx, Media{
		ID: uuid.NewString(), Owner: c.User, SHA256: in.SHA256, Size: in.Size,
		Mime: strings.ToLower(in.Mime), Name: in.Name, ChunkSize: ChunkSize,
	})
}

// PutChunk stores chunk n of an upload the caller owns. The order of steps is the whole design:
//
//  1. the blob store streams the body to disk while hashing it (never a whole chunk in memory);
//  2. it is refused if the length or hash is wrong (ErrChunkRejected): the client resends just
//     this chunk;
//  3. the blob is made durable (fsync, atomic rename);
//  4. only then is "n is stored" recorded in Postgres.
//
// A crash between 3 and 4 costs one resend; the reverse order could claim a chunk that never
// reached the disk, and the upload would fail its final hash with no way to tell which chunk.
// Sending n twice just repeats the same steps with the same bytes: idempotent.
//
// n < 0 means the caller could not parse the index; it is refused after the ownership check, so
// an unknown id still answers "not found" first.
func (u *UploadService) PutChunk(ctx context.Context, c Caller, id string, n int, sha256hex string, body io.Reader) error {
	m, err := u.owned(ctx, c, id)
	if err != nil {
		return err
	}
	want := strings.ToLower(sha256hex)
	if n < 0 || n >= ChunkCount(m) || !isSHA256(want) {
		return ErrBadRequest
	}
	if m.Complete {
		// The finished file never changes, so there's nothing to write. Saying "stored" is true.
		return nil
	}
	expect := ChunkLen(m, n)
	stored, err := u.blobs.PutChunk(ctx, m.ID, n, body, expect, func(written int64, got string) bool {
		return written == expect && got == want
	})
	if err != nil {
		return err
	}
	if !stored {
		return ErrChunkRejected
	}
	err = u.repo.MarkChunk(ctx, m.ID, n)
	if errors.Is(err, ErrMediaComplete) {
		// complete won the race: this chunk is no longer needed, and nothing else will delete it.
		u.blobs.DropChunks(m.ID)
		return nil
	}
	return err
}

// Status is the resume checkpoint.
type Status struct {
	Media
	// Bitmap has one bit per chunk: bit i of byte i>>3 is chunk i. A 200 MiB file is 400 chunks,
	// so the whole checkpoint is 50 bytes. The client sends only the missing chunks: that is the
	// resume.
	Bitmap []byte
}

// Status answers "what do you already have?" for an upload the caller owns.
func (u *UploadService) Status(ctx context.Context, c Caller, id string) (Status, error) {
	m, err := u.owned(ctx, c, id)
	if err != nil {
		return Status{}, err
	}
	count := ChunkCount(m)
	bits := make([]byte, (count+7)/8)
	if m.Complete {
		for i := range count {
			bits[i>>3] |= 1 << (i & 7)
		}
	} else {
		have, err := u.repo.Chunks(ctx, m.ID)
		if err != nil {
			return Status{}, err
		}
		for _, i := range have {
			bits[i>>3] |= 1 << (i & 7)
		}
	}
	return Status{Media: m, Bitmap: bits}, nil
}

// Complete turns the chunks into the final file. Each chunk was already checked on its own; the
// whole-file sha256 catches what per-chunk checks can't (a chunk sent for the wrong index, or a
// client that declared the wrong hash).
//
// It assembles into a NEW file and publishes it as the data, then marks the upload complete.
// Same "persist before you say done" order as a chunk. The data is written once: a late chunk
// PUT can't change a file people are already downloading.
//
// Calling it again after success returns the same answer (idempotent). Two calls racing: the
// first to publish the data wins and the other's file is thrown away; a loser that finds the
// chunks already deleted re-reads the row, sees complete = true and answers success too.
//
// Two failures are made recoverable (review 3, #1 and #3), because a client only resends what
// the status bitmap says is missing:
//   - whole-file hash wrong: forget EVERY chunk, so the client sends them all again
//     (ErrHashMismatch);
//   - a chunk's file is gone although its row says stored: forget that chunk
//     (*MissingChunkError).
//
// Before the fix both answered in a way that left the bitmap full, and the upload was stuck.
func (u *UploadService) Complete(ctx context.Context, c Caller, id string) (Media, error) {
	m, err := u.owned(ctx, c, id)
	if err != nil {
		return Media{}, err
	}
	if m.Complete {
		return m, nil
	}
	have, err := u.repo.Chunks(ctx, m.ID)
	if err != nil {
		return Media{}, err
	}
	if len(have) != ChunkCount(m) {
		return Media{}, ErrIncomplete
	}
	err = u.blobs.Assemble(ctx, m.ID, ChunkCount(m), func(got string) bool { return got == m.SHA256 })
	if err != nil {
		if again, aerr := u.repo.Media(ctx, m.ID); aerr == nil && again.Complete {
			return m, nil
		}
	}
	var missing *MissingChunkError
	switch {
	case errors.Is(err, ErrHashMismatch):
		if ferr := u.repo.ForgetChunks(ctx, m.ID); ferr != nil {
			return Media{}, ferr
		}
		u.blobs.DropChunks(m.ID)
		return Media{}, ErrHashMismatch
	case errors.As(err, &missing):
		if ferr := u.repo.ForgetChunks(ctx, m.ID, missing.N); ferr != nil {
			return Media{}, ferr
		}
		return Media{}, missing
	case err != nil:
		return Media{}, err
	}
	if err := u.repo.CompleteMedia(ctx, m.ID); err != nil {
		return Media{}, err
	}
	if err := u.blobs.DropChunks(m.ID); err != nil {
		slog.Warn("media: could not delete chunks (harmless, only disk)", "id", m.ID, "err", err)
	}
	return m, nil
}

// owned loads the upload named by id and checks the caller uploaded it. The upload endpoints
// are owner-only. Anyone else, and an unknown id, get the same ErrNoMedia, so the answer
// doesn't confirm that an id exists.
func (u *UploadService) owned(ctx context.Context, c Caller, id string) (Media, error) {
	m, err := u.repo.Media(ctx, id)
	if err != nil {
		return Media{}, err
	}
	if m.Owner != c.User {
		return Media{}, ErrNoMedia
	}
	return m, nil
}

// isSHA256 accepts exactly 64 lowercase hex digits.
func isSHA256(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil && s == strings.ToLower(s)
}

// validMime accepts a plain "type/subtype" with no parameters.
func validMime(s string) bool {
	t, params, err := mime.ParseMediaType(s)
	return err == nil && len(params) == 0 && len(s) <= 127 && strings.Count(t, "/") == 1
}
