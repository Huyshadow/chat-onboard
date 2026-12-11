package testenv

import (
	"context"
	"io"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/huydang/backend/internal/core/application/media"
	"github.com/huydang/backend/internal/core/application/reactload"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/jackc/pgx/v5"
)

// ReactStore is what LoadTestReacts needs of the catalogue (the postgres Pool has it). It is an
// interface so this package does not import the adapter, whose own tests import this one.
type ReactStore interface {
	UpsertReacts(ctx context.Context, as []reaction.Asset) error
}

// LoadTestReacts loads the two-react fixture in testdata/reacts (like: idle.webp + hover.json, a
// bar key; fire: idle.png + center.json, not a bar key) through the same loader as `chat reacts
// load`: the bytes go to blobs, the rows to the test database. They are builtin rows (version 1 of
// the seeded ids), so when the test ends they are set back to the seed's placeholders: the next
// test starts from the catalogue it expects, and its media rows are truncated by PGURL anyway.
func LoadTestReacts(t testing.TB, st ReactStore, blobs media.Blobs) {
	t.Helper()
	_, file, _, _ := runtime.Caller(0)
	manifest := filepath.Join(filepath.Dir(file), "testdata", "reacts", "manifest.json")
	if err := reactload.Load(context.Background(), st, blobs, manifest, io.Discard); err != nil {
		t.Fatalf("load test reacts: %v", err)
	}
	t.Cleanup(func() {
		ctx := context.Background()
		conn, err := pgx.Connect(ctx, URL(t))
		if err != nil {
			t.Errorf("restore test reacts: %v", err)
			return
		}
		defer conn.Close(ctx)
		if _, err := conn.Exec(ctx, `UPDATE reacts SET parts = '{}', renderer = 'svg',
				static_path = 'reacts/' || react_key || '/1.svg', animation_path = NULL, content_sha256 = repeat('0', 64)
			WHERE react_key IN ('like', 'fire') AND asset_version = 1 AND owner_id IS NULL`); err != nil {
			t.Errorf("restore test reacts: %v", err)
		}
	})
}
