package store

import (
	"context"
	"sort"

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
func (s *Store) UpsertReacts(ctx context.Context, as []reaction.Asset) error {
	ordered := append([]reaction.Asset(nil), as...)
	sort.SliceStable(ordered, func(i, j int) bool { return ordered[i].Retired && !ordered[j].Retired })

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	for _, a := range ordered {
		status := "published"
		if a.Retired {
			status = "retired"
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
			                    static_path, animation_path, content_sha256, duration_ms, status)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
			ON CONFLICT (react_key, asset_version) DO UPDATE
			   SET display_name = EXCLUDED.display_name, static_path = EXCLUDED.static_path,
			       animation_path = EXCLUDED.animation_path, content_sha256 = EXCLUDED.content_sha256,
			       duration_ms = EXCLUDED.duration_ms, status = EXCLUDED.status`,
			a.ID, a.Key, a.Version, a.DisplayName, a.Renderer, a.StaticPath, anim, a.SHA256, dur, status); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

// Reacts lists every version of every react, retired ones included (old messages still render the
// asset they were sent with), ordered by key then version.
func (s *Store) Reacts(ctx context.Context) ([]reaction.Asset, error) {
	rows, err := s.pool.Query(ctx, `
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
