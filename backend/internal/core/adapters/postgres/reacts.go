package postgres

import (
	"context"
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
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	// One line per load, never one per part: the operator sees what changed (media_new 0 = a rerun).
	slog.InfoContext(ctx, "react.parts_loaded", "reacts", len(as), "parts", nParts,
		"media_new", mediaNew, "media_reused", mediaReused, "ms", time.Since(start).Milliseconds())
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
