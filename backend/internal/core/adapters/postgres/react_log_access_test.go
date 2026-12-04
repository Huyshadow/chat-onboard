package postgres

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
)

func logAccessOp(t *testing.T, st fixture, user, key, op string, conv, serverID int64) {
	t.Helper()
	ctx := context.Background()
	device := "access-" + user
	if _, err := st.pgx.Exec(ctx, `INSERT INTO devices (user_id, device_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, user, device); err != nil {
		t.Fatal(err)
	}
	if _, err := st.pgx.Exec(ctx, `INSERT INTO react_ops (user_id, device_id, client_react_id, conv_id, server_id, react_key, op, status, count)
		VALUES ($1, $2, $3, $4, $5, $6, $7, 'ok', 1)`, user, device, uuid.NewString(), conv, serverID, key, op); err != nil {
		t.Fatal(err)
	}
}

func TestReactCatalogueVisibilityUsesUnclearedActiveLogAdd(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	key := reactKey(t, st)
	customReact(t, st, "alice", key, 1, "")
	seq := reactMsg(t, st, 1)
	logAccessOp(t, st, "alice", key, "add", 1, seq)

	if _, err := st.ReactByKey(ctx, "bob", key); err != nil {
		t.Fatalf("active member cannot see custom react after add: %v", err)
	}
	if _, err := st.ReactByKey(ctx, "carol", key); !errors.Is(err, appreaction.ErrNoReact) {
		t.Fatalf("nonmember lookup = %v, want hidden", err)
	}

	logAccessOp(t, st, "alice", key, "clear", 1, seq)
	if _, err := st.ReactByKey(ctx, "bob", key); !errors.Is(err, appreaction.ErrNoReact) {
		t.Fatalf("custom react remains visible after its last add was cleared: %v", err)
	}
}

func TestReactCatalogueVisibilityRevokesOnRecallAndLeave(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	key := reactKey(t, st)
	customReact(t, st, "alice", key, 1, "")
	seq := reactMsg(t, st, 2)
	logAccessOp(t, st, "alice", key, "add", 2, seq)
	if _, err := st.ReactByKey(ctx, "carol", key); err != nil {
		t.Fatalf("active member lookup: %v", err)
	}
	if _, err := st.pgx.Exec(ctx, `UPDATE conv_members SET left_at = now() WHERE conv_id = 2 AND user_id = 'carol'`); err != nil {
		t.Fatal(err)
	}
	if _, err := st.ReactByKey(ctx, "carol", key); !errors.Is(err, appreaction.ErrNoReact) {
		t.Fatalf("leaver lookup = %v, want hidden", err)
	}
	if _, err := st.pgx.Exec(ctx, `UPDATE conv_members SET left_at = NULL WHERE conv_id = 2 AND user_id = 'carol'`); err != nil {
		t.Fatal(err)
	}
	if _, err := st.pgx.Exec(ctx, `UPDATE messages SET recalled_at = now() WHERE conv_id = 2 AND server_id = $1`, seq); err != nil {
		t.Fatal(err)
	}
	if _, err := st.ReactByKey(ctx, "carol", key); !errors.Is(err, appreaction.ErrNoReact) {
		t.Fatalf("recalled-message lookup = %v, want hidden", err)
	}
}
