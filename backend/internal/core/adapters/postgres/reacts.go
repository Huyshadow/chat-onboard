package postgres

import (
	"context"
	"errors"
	"github.com/google/uuid"
	"log/slog"
	"sort"
	"time"

	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/jackc/pgx/v5"
)

// UpsertReacts loads assets into the catalogue in ONE transaction (ZL-M9 RC-3): a new
// (react_key, asset_version) is inserted, and an existing one gets its display name, paths, hash
// and status updated. The id, renderer and version of an existing row never change, because
// message_reactions rows point at them.
//
// Retired assets go first. reacts_one_published allows one published version per key, and Postgres
// checks it row by row, so a manifest that lists "publish v2" before "retire v1" would otherwise
// fail on its own order. A violation (two published versions of one key in the same load) still
// fails, and rolls back the whole load.
//
// An asset with Parts also gets one complete media row per part (owner "system", one row per
// distinct bytes) and its reacts.parts, static_path (the idle media), animation_path (the center
// media, or none) and content_sha256 (PartsHash) are written from those rows. The bytes themselves
// are the caller's job and go to disk first (see reactsLoad). Loading the same manifest again
// writes the same values, so created_at, the catalogue cursor, never moves.
//
// The database owns a builtin's versions, not the manifest (each checkout builds its own), see
// onNewest; the manifest's id is a seed, replaced by a new one when another version holds it.
func (p *Pool) UpsertReacts(ctx context.Context, as []reaction.Asset) error {
	ordered := append([]reaction.Asset(nil), as...)
	sort.SliceStable(ordered, func(i, j int) bool { return ordered[i].Retired && !ordered[j].Retired })

	start := time.Now()
	var nParts, mediaNew, mediaReused int
	tx, err := p.pgx.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	for _, a := range ordered {
		status := "published"
		if a.Retired {
			status = "retired"
		}
		partsJSON := []byte("{}")
		if len(a.Parts) > 0 {
			w, err := writeParts(ctx, tx, a)
			if err != nil {
				return err
			}
			partsJSON = w.json
			a.StaticPath, a.AnimationPath, a.SHA256 = w.staticPath, w.animation, reaction.PartsHash(a.Parts)
			nParts += len(a.Parts)
			mediaNew += w.mediaNew
			mediaReused += w.mediaReused
		}
		if !a.Retired {
			if err := onNewest(ctx, tx, &a); err != nil {
				return err
			}
		}
		var taken bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM reacts WHERE react_id = $1
			AND (react_key, asset_version) <> ($2, $3))`, a.ID, a.Key, a.Version).Scan(&taken); err != nil {
			return err
		}
		if taken {
			a.ID = uuid.Must(uuid.NewV7())
		}
		var anim *string
		if a.AnimationPath != "" {
			anim = &a.AnimationPath
		}
		var dur *int
		if a.DurationMs != 0 {
			dur = &a.DurationMs
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO reacts (react_id, react_key, asset_version, display_name, renderer,
			                    static_path, animation_path, content_sha256, duration_ms, status, parts)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
			ON CONFLICT (react_key, asset_version) DO UPDATE
			   SET display_name = EXCLUDED.display_name, static_path = EXCLUDED.static_path,
			       animation_path = EXCLUDED.animation_path, content_sha256 = EXCLUDED.content_sha256,
			       duration_ms = EXCLUDED.duration_ms, status = EXCLUDED.status,
			       parts = CASE WHEN EXCLUDED.parts = '{}'::jsonb THEN reacts.parts ELSE EXCLUDED.parts END`,
			a.ID, a.Key, a.Version, a.DisplayName, a.Renderer, a.StaticPath, anim, a.SHA256, dur, status, partsJSON); err != nil {
			return err
		}
	}
	// A builtin whose newest version the manifest retired, with no published version left, is deleted:
	// version N+1 'deleted' (same bytes and parts, old messages still draw it), so the catalogue's change
	// cursor moves and a delta reports it, as DeleteCustom does. A rerun finds 'deleted' newest and adds nothing.
	deleted := 0
	for _, key := range retiredKeys(ordered) {
		tag, err := tx.Exec(ctx, `
			INSERT INTO reacts (react_id, react_key, asset_version, display_name, renderer, static_path, animation_path,
			                    content_sha256, duration_ms, status, parts)
			SELECT $2::uuid, n.react_key, n.asset_version + 1, n.display_name, n.renderer, n.static_path, n.animation_path,
			       n.content_sha256, n.duration_ms, 'deleted', n.parts
			  FROM (SELECT * FROM reacts WHERE react_key = $1 AND owner_id IS NULL ORDER BY asset_version DESC LIMIT 1) n
			 WHERE n.status = 'retired'
			   AND NOT EXISTS (SELECT 1 FROM reacts p WHERE p.react_key = $1 AND p.status = 'published')`,
			key, uuid.Must(uuid.NewV7()).String())
		if err != nil {
			return err
		}
		deleted += int(tag.RowsAffected())
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	// One line per load, never one per part: the operator sees what changed (media_new 0 = a rerun).
	slog.InfoContext(ctx, "react.parts_loaded", "reacts", len(as), "parts", nParts,
		"media_new", mediaNew, "media_reused", mediaReused, "deleted", deleted, "ms", time.Since(start).Milliseconds())
	return nil
}

// Reacts lists every version of every react, retired ones included (old messages still render the
// asset they were sent with), ordered by key then version.
func (p *Pool) Reacts(ctx context.Context) ([]reaction.Asset, error) {
	rows, err := p.pgx.Query(ctx, `
		SELECT react_id, react_key, asset_version, display_name, renderer, static_path,
		       coalesce(animation_path, ''), content_sha256, coalesce(duration_ms, 0), status = 'retired'
		  FROM reacts ORDER BY react_key, asset_version`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (reaction.Asset, error) {
		var a reaction.Asset
		err := row.Scan(&a.ID, &a.Key, &a.Version, &a.DisplayName, &a.Renderer, &a.StaticPath,
			&a.AnimationPath, &a.SHA256, &a.DurationMs, &a.Retired)
		return a, err
	})
}

// onNewest moves a published builtin onto the key's newest version in the database. A manifest from
// a checkout that missed a bump lists an older version: with the newest's bytes it loads as the
// newest (a plain update). New bytes are a new version: the published one is retired and a goes in
// at max(its version, newest+1). The newest's bytes under a higher version stay as they are, and
// reacts_one_published refuses them (nothing changed, so it is no new version).
func onNewest(ctx context.Context, tx pgx.Tx, a *reaction.Asset) error {
	var version int
	var sha, status string
	err := tx.QueryRow(ctx, `
		SELECT asset_version, content_sha256, status FROM reacts
		 WHERE react_key = $1 AND owner_id IS NULL ORDER BY asset_version DESC LIMIT 1`, a.Key).Scan(&version, &sha, &status)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return nil
	case err != nil:
		return err
	case a.Version == version:
		return nil
	case sha == a.SHA256 && status != "deleted":
		a.Version = max(a.Version, version)
		return nil
	}
	if _, err := tx.Exec(ctx, `UPDATE reacts SET status = 'retired'
		WHERE react_key = $1 AND owner_id IS NULL AND status = 'published'`, a.Key); err != nil {
		return err
	}
	a.Version = max(a.Version, version+1)
	return nil
}

// retiredKeys lists, once each in manifest order, the keys of the assets the manifest retires.
func retiredKeys(as []reaction.Asset) []string {
	seen := map[string]bool{}
	var keys []string
	for _, a := range as {
		if a.Retired && !seen[a.Key] {
			seen[a.Key] = true
			keys = append(keys, a.Key)
		}
	}
	return keys
}
