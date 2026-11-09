package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/jackc/pgx/v5"
)

// Media is what Postgres knows about one upload (ZL-M3). The bytes themselves live on disk,
// managed by internal/media; this row says whose they are, how big, and whether they're done.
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

// ErrNoMedia means no upload has that id.
var ErrNoMedia = errors.New("store: no such media")

// ErrSizeMismatch means the owner already has an upload with this sha256 but a different size.
// Two files with one sha256 and different sizes can't both be real, so the request is a bug.
var ErrSizeMismatch = errors.New("store: sha256 already uploaded with a different size")

// ErrMediaUnusable means a SEND referenced a file that doesn't exist, isn't complete, or that
// the sender may not read. The three are deliberately one error: telling them apart would let a
// client probe which ids exist.
var ErrMediaUnusable = errors.New("store: attachment not usable")

const mediaColumns = `id, owner, sha256, size, mime, name, chunk_size, complete, state`

// scanMedia reads one row in mediaColumns order.
func scanMedia(row pgx.Row) (Media, error) {
	var m Media
	var id uuid.UUID
	err := row.Scan(&id, &m.Owner, &m.SHA256, &m.Size, &m.Mime, &m.Name, &m.ChunkSize, &m.Complete, &m.State)
	if errors.Is(err, pgx.ErrNoRows) {
		return Media{}, ErrNoMedia
	}
	m.ID = id.String()
	return m, err
}

// CreateMedia starts an upload, or returns the existing one for the same (owner, sha256). That
// is content addressing: the hash of the bytes is the real key, so a client that crashed before
// it saved the id, or uploads the same video twice, lands on the same upload and resumes it.
//
// It is one statement, so two devices posting the same file at once can't create two rows:
// ON CONFLICT turns the loser into a no-op update that still RETURNs the winner's row.
func (s *Store) CreateMedia(ctx context.Context, m Media) (Media, error) {
	got, err := scanMedia(s.pool.QueryRow(ctx,
		`INSERT INTO media (id, owner, sha256, size, mime, name, chunk_size)
		 VALUES ($1, $2, $3, $4, $5, $6, $7)
		 ON CONFLICT (owner, sha256) DO UPDATE SET owner = EXCLUDED.owner
		 RETURNING `+mediaColumns,
		m.ID, m.Owner, m.SHA256, m.Size, m.Mime, m.Name, m.ChunkSize))
	if err != nil {
		return Media{}, err
	}
	if got.Size != m.Size {
		return Media{}, ErrSizeMismatch
	}
	return got, nil
}

// Media loads one upload by id. An id that isn't a UUID is simply "not found".
func (s *Store) Media(ctx context.Context, id string) (Media, error) {
	uid, err := uuid.Parse(id)
	if err != nil {
		return Media{}, ErrNoMedia
	}
	return scanMedia(s.pool.QueryRow(ctx, `SELECT `+mediaColumns+` FROM media WHERE id = $1`, uid))
}

// ErrMediaComplete means the upload finished while a chunk was still arriving: the chunk isn't
// needed any more, and the caller should delete its file.
var ErrMediaComplete = errors.New("store: media already complete")

// MarkChunk records that chunk n's bytes are safely on disk. The caller must have fsynced the
// chunk file first: this row is the promise "you don't need to send n again". Marking twice is
// a no-op, which is what makes a retried chunk PUT idempotent.
//
// FOR SHARE on the media row serializes this with CompleteMedia's UPDATE (review 3, #5). Without
// it, a chunk PUT racing `complete` could insert its row just after complete deleted them all,
// leaving a row (and a chunk file) nobody would ever clean up. With it, either the chunk lands
// first and complete's DELETE sees it, or complete lands first and the insert finds complete =
// true and does nothing.
func (s *Store) MarkChunk(ctx context.Context, id string, n int) error {
	tag, err := s.pool.Exec(ctx,
		`INSERT INTO media_chunks (media_id, n)
		 SELECT $1, $2 WHERE EXISTS (SELECT 1 FROM media WHERE id = $1 AND NOT complete FOR SHARE)
		 ON CONFLICT DO NOTHING`, id, n)
	if err != nil || tag.RowsAffected() == 1 {
		return err
	}
	var complete bool
	if err := s.pool.QueryRow(ctx, `SELECT complete FROM media WHERE id = $1`, id).Scan(&complete); err != nil {
		return err
	}
	if complete {
		return ErrMediaComplete
	}
	return nil
}

// ForgetChunks deletes chunk rows: the given numbers, or all of them when none are given. Used
// when the bytes behind a row turned out to be wrong or missing, so the status bitmap tells the
// client to send them again. The caller deletes the rows BEFORE the files: a row must never
// outlive its file, but a file without a row is just garbage.
func (s *Store) ForgetChunks(ctx context.Context, id string, ns ...int) error {
	if len(ns) == 0 {
		_, err := s.pool.Exec(ctx, `DELETE FROM media_chunks WHERE media_id = $1`, id)
		return err
	}
	_, err := s.pool.Exec(ctx, `DELETE FROM media_chunks WHERE media_id = $1 AND n = ANY($2)`, id, ns)
	return err
}

// Chunks lists the stored chunk numbers in order: the server side of the resume bitmap.
func (s *Store) Chunks(ctx context.Context, id string) ([]int, error) {
	rows, err := s.pool.Query(ctx, `SELECT n FROM media_chunks WHERE media_id = $1 ORDER BY n`, id)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[int])
}

// CompleteMedia marks the upload finished and forgets its chunk rows, in one transaction. The
// caller must have the final file in place first ("persist before you say done"): from this
// commit on, the file can be attached to messages and downloaded.
func (s *Store) CompleteMedia(ctx context.Context, id string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `UPDATE media SET complete = true, state = 'processing' WHERE id = $1`, id); err != nil {
		return err
	}
	// ZL-M8: the processing saga starts in the same transaction, so a completed file always has
	// a job and a job always has a completed file (see store/jobs.go).
	if _, err := tx.Exec(ctx, `INSERT INTO media_jobs (media_id, step) VALUES ($1, $2) ON CONFLICT DO NOTHING`, id, StepScan); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM media_chunks WHERE media_id = $1`, id); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// CanReadMedia answers "may user download this file?": yes for the uploader, or for a member of
// any conversation that has a message referencing it. Access follows the conversation, the same
// way reading a message does; there is no separate share list to keep in sync. Someone who left
// the conversation keeps their row (and reactions), but loses access, so only active members count.
func (s *Store) CanReadMedia(ctx context.Context, id, user string) (bool, error) {
	uid, err := uuid.Parse(id)
	if err != nil {
		return false, nil
	}
	var ok bool
	err = s.pool.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM media WHERE id = $1 AND owner = $2)
		     OR EXISTS (SELECT 1 FROM messages m JOIN conv_members c ON c.conv_id = m.conv_id
		                 WHERE m.media_id = $1 AND c.user_id = $2 AND c.left_at IS NULL)`,
		uid, user).Scan(&ok)
	return ok, err
}

// AttachmentFor turns a client's attachment claim into the server's own version, or returns
// ErrMediaUnusable. Two rules:
//
//  1. The sender must be able to READ the file. Attaching a file to a message grants every
//     member of that conversation read access, so without this check carol could attach any id
//     she learned and hand alice's private upload to whoever she likes. Forwarding a file someone
//     sent you still works, because you can read it.
//  2. Only media_id and name come from the client. size, mime and sha256 come from our row, so
//     a client can't label an HTML file "image/png" for everyone who receives it.
func (s *Store) AttachmentFor(ctx context.Context, user string, claim proto.Attachment) (proto.Attachment, error) {
	m, err := s.Media(ctx, claim.MediaID)
	if errors.Is(err, ErrNoMedia) {
		return proto.Attachment{}, ErrMediaUnusable
	}
	if err != nil {
		return proto.Attachment{}, err
	}
	if !m.Complete || m.State == MediaRejected { // a quarantined file can't be shared (ZL-M8)
		return proto.Attachment{}, ErrMediaUnusable
	}
	ok, err := s.CanReadMedia(ctx, m.ID, user)
	if err != nil {
		return proto.Attachment{}, err
	}
	if !ok {
		return proto.Attachment{}, ErrMediaUnusable
	}
	name := claim.Name
	if name == "" {
		name = m.Name
	}
	return proto.Attachment{MediaID: m.ID, Name: name, Size: m.Size, Mime: m.Mime, SHA256: m.SHA256}, nil
}
