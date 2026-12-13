package postgres

import (
	"context"
	"errors"

	"github.com/google/uuid"
	appmedia "github.com/huydang/backend/internal/core/application/media"
	"github.com/jackc/pgx/v5"
)

var _ appmedia.Repository = (*Pool)(nil)

const mediaColumns = `id, owner, sha256, size, mime, name, chunk_size, complete, state`

// scanMedia reads one row in mediaColumns order.
func scanMedia(row pgx.Row) (appmedia.Media, error) {
	var m appmedia.Media
	var id uuid.UUID
	err := row.Scan(&id, &m.Owner, &m.SHA256, &m.Size, &m.Mime, &m.Name, &m.ChunkSize, &m.Complete, &m.State)
	if errors.Is(err, pgx.ErrNoRows) {
		return appmedia.Media{}, appmedia.ErrNoMedia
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
func (p *Pool) CreateMedia(ctx context.Context, m appmedia.Media) (appmedia.Media, error) {
	got, err := scanMedia(p.pgx.QueryRow(ctx,
		`INSERT INTO media (id, owner, sha256, size, mime, name, chunk_size)
		 VALUES ($1, $2, $3, $4, $5, $6, $7)
		 ON CONFLICT (owner, sha256) DO UPDATE SET owner = EXCLUDED.owner
		 RETURNING `+mediaColumns,
		m.ID, m.Owner, m.SHA256, m.Size, m.Mime, m.Name, m.ChunkSize))
	if err != nil {
		return appmedia.Media{}, err
	}
	if got.Size != m.Size {
		return appmedia.Media{}, appmedia.ErrSizeMismatch
	}
	return got, nil
}

// Media loads one upload by id. An id that isn't a UUID is simply "not found".
func (p *Pool) Media(ctx context.Context, id string) (appmedia.Media, error) {
	uid, err := uuid.Parse(id)
	if err != nil {
		return appmedia.Media{}, appmedia.ErrNoMedia
	}
	return scanMedia(p.pgx.QueryRow(ctx, `SELECT `+mediaColumns+` FROM media WHERE id = $1`, uid))
}

// MarkChunk records that chunk n's bytes are safely on disk. The caller must have fsynced the
// chunk file first: this row is the promise "you don't need to send n again". Marking twice is
// a no-op, which is what makes a retried chunk PUT idempotent.
//
// FOR SHARE on the media row serializes this with CompleteMedia's UPDATE (review 3, #5). Without
// it, a chunk PUT racing `complete` could insert its row just after complete deleted them all,
// leaving a row (and a chunk file) nobody would ever clean up. With it, either the chunk lands
// first and complete's DELETE sees it, or complete lands first and the insert finds complete =
// true and does nothing.
func (p *Pool) MarkChunk(ctx context.Context, id string, n int) error {
	tag, err := p.pgx.Exec(ctx,
		`INSERT INTO media_chunks (media_id, n)
		 SELECT $1, $2 WHERE EXISTS (SELECT 1 FROM media WHERE id = $1 AND NOT complete FOR SHARE)
		 ON CONFLICT DO NOTHING`, id, n)
	if err != nil || tag.RowsAffected() == 1 {
		return err
	}
	var complete bool
	if err := p.pgx.QueryRow(ctx, `SELECT complete FROM media WHERE id = $1`, id).Scan(&complete); err != nil {
		return err
	}
	if complete {
		return appmedia.ErrMediaComplete
	}
	return nil
}

// ForgetChunks deletes chunk rows: the given numbers, or all of them when none are given. Used
// when the bytes behind a row turned out to be wrong or missing, so the status bitmap tells the
// client to send them again. The caller deletes the rows BEFORE the files: a row must never
// outlive its file, but a file without a row is just garbage.
func (p *Pool) ForgetChunks(ctx context.Context, id string, ns ...int) error {
	if len(ns) == 0 {
		_, err := p.pgx.Exec(ctx, `DELETE FROM media_chunks WHERE media_id = $1`, id)
		return err
	}
	_, err := p.pgx.Exec(ctx, `DELETE FROM media_chunks WHERE media_id = $1 AND n = ANY($2)`, id, ns)
	return err
}

// Chunks lists the stored chunk numbers in order: the server side of the resume bitmap.
func (p *Pool) Chunks(ctx context.Context, id string) ([]int, error) {
	rows, err := p.pgx.Query(ctx, `SELECT n FROM media_chunks WHERE media_id = $1 ORDER BY n`, id)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[int])
}

// CompleteMedia marks the upload finished and forgets its chunk rows, in one transaction. The
// caller must have the final file in place first ("persist before you say done"): from this
// commit on, the file can be attached to messages and downloaded.
func (p *Pool) CompleteMedia(ctx context.Context, id string) error {
	tx, err := p.pgx.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `UPDATE media SET complete = true, state = 'processing' WHERE id = $1`, id); err != nil {
		return err
	}
	// ZL-M8: the processing saga starts in the same transaction, so a completed file always has
	// a job and a job always has a completed file.
	if _, err := tx.Exec(ctx, `INSERT INTO media_jobs (media_id, step) VALUES ($1, $2) ON CONFLICT DO NOTHING`, id, appmedia.StepScan); err != nil {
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
// v1/5: a custom react's file and still follow the react the same way: readable by an active
// member of a conversation with an uncleared add on an unrecalled message (§8.14).
// Asset sync: the parts of a react (reacts.parts) follow the same rules, and the parts of a builtin
// (owner_id NULL), of any version, published or retired, are readable by every user. The jsonpath is
// built from the parsed UUID's text, never from the raw id, and a constant `@@` is what the
// jsonb_path_ops GIN index (reacts_parts) serves. A system media that is no react's part is not
// matched by any branch, so it stays unreadable.
func (p *Pool) CanReadMedia(ctx context.Context, id, user string) (bool, error) {
	uid, err := uuid.Parse(id)
	if err != nil {
		return false, nil
	}
	var ok bool
	err = p.pgx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM media WHERE id = $1 AND owner = $2)
		     OR EXISTS (SELECT 1 FROM messages m JOIN conv_members c ON c.conv_id = m.conv_id
		                 WHERE m.media_id = $1 AND c.user_id = $2 AND c.left_at IS NULL)
		     OR EXISTS (SELECT 1 FROM reacts r
		                 WHERE (r.media_id = $1 OR r.still_media_id = $1 OR `+partOf("$1")+`) AND `+reactVisibleToUser("$2")+`)
		     OR EXISTS (SELECT 1 FROM reacts r WHERE r.owner_id IS NULL AND `+partOf("$1")+`)`,
		uid, user).Scan(&ok)
	return ok, err
}

// IsReactPart answers "is this media one of the parts of some react?": any react version (builtin or
// custom, published or retired) that lists it in reacts.parts. The download brake uses it to limit
// react part downloads and nothing else. It is the same index-served jsonpath as CanReadMedia, and
// an id that is no uuid is simply no part.
func (p *Pool) IsReactPart(ctx context.Context, id string) (bool, error) {
	uid, err := uuid.Parse(id)
	if err != nil {
		return false, nil
	}
	var ok bool
	err = p.pgx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM reacts r WHERE `+partOf("$1")+`)`, uid).Scan(&ok)
	return ok, err
}

// partOf is the condition "media idParam is one of this react's parts". idParam must be a
// parsed-UUID parameter ($n bound to a uuid.UUID): its canonical text is the only thing that gets
// formatted into the jsonpath, so no caller-supplied text can change the path.
func partOf(idParam string) string {
	return `r.parts @@ format('$.*.media_id == "%s"', ` + idParam + `::text)::jsonpath`
}
