package postgres

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/google/uuid"

	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

var _ appreaction.CatalogueStore = (*Pool)(nil)

// newestReactColumns picks each react's newest version (its rev) among the rows the WHERE keeps;
// change is that version's created_at in microseconds, the catalogue cursor (every catalogue
// change, delete included, adds a version). reactVisibleToUser is the §8.14 rule: an uncleared add
// on an unrecalled message in one of the caller's active conversations (builtins and the owner are
// checked beside it). Clear rows remain in the log after pruning, so visibility is derived directly
// from the latest per-user operation rather than materialized reaction state.
const (
	newestReactColumns = `DISTINCT ON (r.react_key) r.react_id::text, r.react_key, r.display_name, COALESCE(r.owner_id, ''),
	        r.asset_version, r.status <> 'published', r.renderer, r.static_path, COALESCE(r.animation_path, ''),
	        r.content_sha256, (extract(epoch FROM r.created_at) * 1000000)::bigint AS change, r.parts`
)

func reactVisibleToUser(userParam string) string {
	return `EXISTS (SELECT 1 FROM react_ops a
	                JOIN conv_members c ON c.conv_id = a.conv_id
	                JOIN messages m ON m.conv_id = a.conv_id AND m.server_id = a.server_id
	               WHERE c.user_id = ` + userParam + ` AND c.left_at IS NULL
	                 AND m.recalled_at IS NULL
	                 AND a.react_key = r.react_key AND a.op = 'add' AND a.status = 'ok'
	                 AND a.id > COALESCE((SELECT max(x.id) FROM react_ops x
	                                       WHERE x.conv_id = a.conv_id AND x.server_id = a.server_id
	                                         AND x.user_id = a.user_id AND x.op = 'clear'
	                                         AND x.status = 'ok'
	                                         AND (x.react_key = a.react_key OR x.react_key IS NULL)), 0))`
}

func scanReact(row pgx.Row) (appreaction.React, error) {
	var x appreaction.React
	var parts []byte
	err := row.Scan(&x.ID, &x.Key, &x.Name, &x.OwnerID, &x.Rev, &x.Deleted, &x.Renderer, &x.StaticPath,
		&x.AnimationPath, &x.SHA256, &x.Change, &parts)
	if err != nil {
		return x, err
	}
	var wire map[string]partJSON
	if err := json.Unmarshal(parts, &wire); err != nil {
		return x, err
	}
	x.Parts = make(map[string]appreaction.PartRef, len(wire))
	for n, p := range wire {
		x.Parts[n] = appreaction.PartRef{MediaID: p.MediaID, SHA256: p.SHA256, Bytes: p.Bytes}
	}
	return x, nil
}

// Catalogue implements appreaction.CatalogueStore: the builtins, mine, and the asked-for keys I
// can see, as their newest version, changed after sinceRev (spec §6.5, Ruling R2).
func (p *Pool) Catalogue(ctx context.Context, user string, sinceRev int64, keys []string) ([]appreaction.React, int64, error) {
	if keys == nil {
		keys = []string{}
	}
	rows, err := p.pgx.Query(ctx, `
		SELECT * FROM (
		  SELECT `+newestReactColumns+`
		    FROM reacts r
		   WHERE r.owner_id IS NULL OR r.owner_id = $1 OR (r.react_key = ANY($3) AND `+reactVisibleToUser("$1")+`)
		   ORDER BY r.react_key, r.asset_version DESC) newest
		 WHERE change > $2
		 ORDER BY react_key`, user, sinceRev, keys)
	if err != nil {
		return nil, 0, err
	}
	all, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (appreaction.React, error) { return scanReact(r) })
	if err != nil {
		return nil, 0, err
	}
	rev, list := sinceRev, make([]appreaction.React, 0, len(all))
	for _, x := range all {
		rev = max(rev, x.Change)
		// A first fetch has nothing to hide: a deleted react is left out (an old message that
		// uses it looks it up by key). A delta reports the deletion.
		if sinceRev == 0 && x.Deleted {
			continue
		}
		list = append(list, x)
	}
	return list, rev, nil
}

// ReactByKey implements appreaction.CatalogueStore.
func (p *Pool) ReactByKey(ctx context.Context, user, key string) (appreaction.React, error) {
	x, err := scanReact(p.pgx.QueryRow(ctx, `
		SELECT `+newestReactColumns+`
		  FROM reacts r
		 WHERE r.react_key = $2 AND (r.owner_id IS NULL OR r.owner_id = $1 OR `+reactVisibleToUser("$1")+`)
		 ORDER BY r.react_key, r.asset_version DESC`, user, key))
	if errors.Is(err, pgx.ErrNoRows) {
		return appreaction.React{}, appreaction.ErrNoReact
	}
	return x, err
}

// DeleteCustom marks the owner's react deleted (DELETE /reacts/{key}): the published version is
// retired and a version with status 'deleted' (same bytes, rev + 1) is added, so it is the newest
// and a catalogue delta reports it. Deleting twice is a no-op. Someone else's key is ErrNotOwner;
// a key with no custom react is ErrNoReact.
func (p *Pool) DeleteCustom(ctx context.Context, owner, key string) error {
	tx, err := p.pgx.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var id string
	err = tx.QueryRow(ctx, `
		UPDATE reacts SET status = 'retired'
		 WHERE react_key = $2 AND owner_id = $1 AND status = 'published'
		RETURNING react_id::text`, owner, key).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return p.ownerCheck(ctx, owner, key)
	}
	if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO reacts (react_id, react_key, asset_version, display_name, renderer, static_path, animation_path,
		                    content_sha256, duration_ms, status, owner_id, media_id, still_media_id)
		SELECT $2::uuid, react_key, asset_version + 1, display_name, renderer, static_path, animation_path,
		       content_sha256, duration_ms, 'deleted', owner_id, media_id, still_media_id
		  FROM reacts WHERE react_id = $1::uuid`, id, uuid.Must(uuid.NewV7()).String()); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// ownerCheck answers why a write to key found no published row of owner's: nil when the owner's
// react exists (already deleted), ErrNotOwner when it is someone else's, else ErrNoReact.
func (p *Pool) ownerCheck(ctx context.Context, owner, key string) error {
	var who *string
	err := p.pgx.QueryRow(ctx, `SELECT owner_id FROM reacts WHERE react_key = $1 ORDER BY asset_version DESC LIMIT 1`, key).Scan(&who)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return appreaction.ErrNoReact
	case err != nil:
		return err
	case who == nil || *who != owner:
		return appreaction.ErrNotOwner
	}
	return nil
}

var _ appreaction.CustomStore = (*Pool)(nil)

// PublishedBySHA implements appreaction.CustomStore: the owner's published react with these bytes.
func (p *Pool) PublishedBySHA(ctx context.Context, owner, sha string) (appreaction.React, bool, error) {
	x, err := scanReact(p.pgx.QueryRow(ctx, `
		SELECT `+newestReactColumns+`
		  FROM reacts r
		 WHERE r.owner_id = $1 AND r.content_sha256 = $2 AND r.status = 'published'
		 ORDER BY r.react_key, r.asset_version DESC`, owner, sha))
	if errors.Is(err, pgx.ErrNoRows) {
		return appreaction.React{}, false, nil
	}
	return x, err == nil, err
}

// CreateCustom implements appreaction.CustomStore: version 1 of a new key.
func (p *Pool) CreateCustom(ctx context.Context, n appreaction.NewCustom) (appreaction.React, error) {
	tx, err := p.pgx.Begin(ctx)
	if err != nil {
		return appreaction.React{}, err
	}
	defer tx.Rollback(ctx)
	if err := insertCustom(ctx, tx, n, 1); err != nil {
		return appreaction.React{}, err
	}
	return commitNewest(ctx, tx, n.Key)
}

// ReplaceCustom implements appreaction.CustomStore: retire the owner's published version and add
// version + 1 under the same key, in one tx (the row lock orders two replaces of one key).
func (p *Pool) ReplaceCustom(ctx context.Context, n appreaction.NewCustom) (appreaction.React, error) {
	tx, err := p.pgx.Begin(ctx)
	if err != nil {
		return appreaction.React{}, err
	}
	defer tx.Rollback(ctx)
	var version int
	err = tx.QueryRow(ctx, `
		UPDATE reacts SET status = 'retired'
		 WHERE react_key = $2 AND owner_id = $1 AND status = 'published'
		RETURNING asset_version`, n.Owner, n.Key).Scan(&version)
	if errors.Is(err, pgx.ErrNoRows) {
		if err := p.ownerCheck(ctx, n.Owner, n.Key); err != nil {
			return appreaction.React{}, err
		}
		return appreaction.React{}, appreaction.ErrNoReact // the owner's react is deleted
	}
	if err != nil {
		return appreaction.React{}, err
	}
	if err := insertCustom(ctx, tx, n, version+1); err != nil {
		return appreaction.React{}, err
	}
	return commitNewest(ctx, tx, n.Key)
}

func insertCustom(ctx context.Context, tx pgx.Tx, n appreaction.NewCustom, version int) error {
	var anim *string
	if n.AnimationPath != "" {
		anim = &n.AnimationPath
	}
	_, err := tx.Exec(ctx, `
		INSERT INTO reacts (react_id, react_key, asset_version, display_name, renderer, static_path, animation_path,
		                    content_sha256, owner_id, media_id, still_media_id)
		VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10::uuid, $11::uuid)`,
		uuid.Must(uuid.NewV7()).String(), n.Key, version, n.Name, n.Renderer, n.StaticPath, anim,
		n.SHA256, n.Owner, n.MediaID, n.StillMediaID)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == "reacts_owner_sha" {
		return appreaction.ErrDuplicateReact
	}
	return err
}

// commitNewest reads key's newest version inside tx, then commits.
func commitNewest(ctx context.Context, tx pgx.Tx, key string) (appreaction.React, error) {
	x, err := scanReact(tx.QueryRow(ctx, `
		SELECT `+newestReactColumns+` FROM reacts r WHERE r.react_key = $1
		 ORDER BY r.react_key, r.asset_version DESC`, key))
	if err != nil {
		return appreaction.React{}, err
	}
	return x, tx.Commit(ctx)
}
