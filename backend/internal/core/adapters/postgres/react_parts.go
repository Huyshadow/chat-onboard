package postgres

import (
	"context"
	"encoding/json"
	"sort"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/jackc/pgx/v5"
)

// systemOwner owns the media rows of builtin react parts. media is unique per (owner, sha256), so
// two reacts that ship the same bytes share one row.
const systemOwner = "system"

// partJSON is one part inside reacts.parts (migration 008).
type partJSON struct {
	MediaID string `json:"media_id"`
	SHA256  string `json:"sha256"`
	Bytes   int64  `json:"bytes"`
}

// partsWritten is what writeParts did, for the one summary log line of a load.
type partsWritten struct {
	json                  []byte // the reacts.parts value
	staticPath, animation string // "media/<idle id>", "media/<center id>" or ""
	ids                   map[string]uuid.UUID
	mediaNew, mediaReused int
}

// writeParts makes sure every part of a has a complete media row and returns the reacts.parts JSON.
// A row that already exists for the same bytes keeps its id (ON CONFLICT DO NOTHING, then read the
// id back), so identical bytes are one media row however many reacts or loads name them.
func writeParts(ctx context.Context, tx pgx.Tx, a reaction.Asset) (partsWritten, error) {
	w := partsWritten{ids: map[string]uuid.UUID{}}
	names := make([]string, 0, len(a.Parts))
	for n := range a.Parts {
		names = append(names, n)
	}
	sort.Strings(names)
	parts := make(map[string]partJSON, len(names))
	for _, n := range names {
		p := a.Parts[n]
		tag, err := tx.Exec(ctx, `
			INSERT INTO media (id, owner, sha256, size, mime, name, chunk_size, complete)
			VALUES ($1, $2, $3, $4::bigint, $5, $6, $4::int, true)
			ON CONFLICT (owner, sha256) DO NOTHING`,
			p.MediaID, systemOwner, p.SHA256, p.Bytes, p.Mime(), a.Key+"-"+n)
		if err != nil {
			return w, err
		}
		if tag.RowsAffected() == 1 {
			w.mediaNew++
		} else {
			w.mediaReused++
		}
		var id uuid.UUID
		if err := tx.QueryRow(ctx, `SELECT id FROM media WHERE owner = $1 AND sha256 = $2`,
			systemOwner, p.SHA256).Scan(&id); err != nil {
			return w, err
		}
		w.ids[n] = id
		parts[n] = partJSON{MediaID: id.String(), SHA256: p.SHA256, Bytes: p.Bytes}
	}
	b, err := json.Marshal(parts)
	if err != nil {
		return w, err
	}
	w.json = b
	if id, ok := w.ids["idle"]; ok {
		w.staticPath = "media/" + id.String()
	}
	if id, ok := w.ids["center"]; ok {
		w.animation = "media/" + id.String()
	}
	return w, nil
}
