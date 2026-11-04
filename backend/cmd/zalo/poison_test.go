package main

import (
	"context"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/testenv"
)

// fakeMembers maps conversations to their members.
type fakeMembers map[int64][]string

// Members returns conv's members.
func (f fakeMembers) Members(_ context.Context, conv int64) ([]string, error) { return f[conv], nil }

// TestPoisonRefusesRealConversation: poison writes a fake message from "mallory", so it must
// only target a conversation nobody is in.
func TestPoisonRefusesRealConversation(t *testing.T) {
	members := fakeMembers{1: {"alice", "bob"}}
	err := refuseRealConv(context.Background(), members, 1)
	if err == nil || !strings.Contains(err.Error(), "has members") {
		t.Fatalf("conv 1 with members: err = %v, want a refusal", err)
	}
	if err := refuseRealConv(context.Background(), members, 17); err != nil {
		t.Fatalf("conv 17 with no members: err = %v, want nil", err)
	}
}

// TestPoisonInputErrors: a conv argument that isn't a number is refused before anything is
// opened; a conversation with members (conv 1, alice and bob) is refused by the real store
// lookup so the fake "mallory" message can't reach real devices; and with Postgres down the
// guard fails closed instead of writing the record unchecked.
func TestPoisonInputErrors(t *testing.T) {
	ctx := context.Background()
	k := kafkaEnv{brokers: []string{"127.0.0.1:1"}}
	if err := k.poison(ctx, "seventeen"); err == nil || !strings.Contains(err.Error(), "is not a number") {
		t.Errorf("non-numeric: err = %v", err)
	}
	t.Setenv("ZALO_PG", testenv.PGURL(t))
	if err := k.poison(ctx, "1"); err == nil || !strings.Contains(err.Error(), "refusing conv 1") {
		t.Errorf("conv 1: err = %v, want a refusal", err)
	}
	if err := k.checkPoisonTarget(ctx, 17); err != nil {
		t.Errorf("conv 17 has no members: err = %v", err)
	}
	t.Setenv("ZALO_PG", "postgres://zalo:zalo@127.0.0.1:1/zalo?connect_timeout=1")
	if err := k.poison(ctx, ""); err == nil || !strings.Contains(err.Error(), "can't check conv 17's members") {
		t.Errorf("postgres down: err = %v, want the guard to fail closed", err)
	}
}
