package testenv_test

import (
	"context"
	"io"
	"testing"

	"github.com/huydang/backend/internal/core/adapters/filesystem"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// TestLoadTestReacts: the fixture manifest (one bar key, one other) loads through the same loader
// as `chat reacts load`: both reacts get parts, every part's bytes can be opened by media id, and
// when the test ends the two builtin rows are back to the seed's placeholders.
func TestLoadTestReacts(t *testing.T) {
	ctx := context.Background()
	pg := testenv.PGURL(t)
	st, err := postgres.Open(ctx, pg)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	conn, err := pgx.Connect(ctx, pg)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	blobs := filesystem.NewBlobs(t.TempDir())

	t.Run("loads", func(t *testing.T) {
		testenv.LoadTestReacts(t, st, blobs)
		for key, parts := range map[string][]string{"like": {"hover", "idle"}, "fire": {"center", "idle"}} {
			var got []string
			rows, err := conn.Query(ctx, `SELECT p.key, p.value->>'media_id' FROM reacts r, jsonb_each(r.parts) p
				WHERE r.react_key = $1 AND r.status = 'published' ORDER BY p.key`, key)
			if err != nil {
				t.Fatal(err)
			}
			for rows.Next() {
				var name, id string
				if err := rows.Scan(&name, &id); err != nil {
					t.Fatal(err)
				}
				got = append(got, name)
				r, size, err := blobs.Open(id)
				if err != nil {
					t.Fatalf("%s/%s: media %s: %v", key, name, id, err)
				}
				b, _ := io.ReadAll(r)
				r.Close()
				if int64(len(b)) != size || size == 0 {
					t.Fatalf("%s/%s: read %d bytes, size %d", key, name, len(b), size)
				}
			}
			rows.Close()
			if len(got) != len(parts) || got[0] != parts[0] || got[1] != parts[1] {
				t.Fatalf("%s parts = %v, want %v", key, got, parts)
			}
		}
	})

	var n int
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM reacts WHERE react_key IN ('like', 'fire') AND parts <> '{}'::jsonb`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("builtin rows still holding fixture parts after the subtest = %d (err %v), want 0", n, err)
	}
}
