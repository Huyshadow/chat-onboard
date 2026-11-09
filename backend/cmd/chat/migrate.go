package main

import (
	"context"
	"fmt"

	"github.com/huydang/backend/internal/core/adapters/postgres"
)

// runMigrate applies the schema and seed (idempotent).
func runMigrate(ctx context.Context) error {
	st, err := postgres.Open(ctx, pgURL())
	if err != nil {
		return err
	}
	defer st.Close()
	if err := st.Migrate(ctx); err != nil {
		return err
	}
	fmt.Println("migrated: conv 1 = alice,bob · conv 2 = alice,bob,carol")
	return nil
}
