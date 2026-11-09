package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/domain/reaction"
)

// runReacts is `chat reacts load <manifest.json>` (ZL-M9 RC-3): the operator side of the react
// catalogue. It reads a trusted manifest, validates all of it, and upserts it in one transaction;
// a manifest with one bad entry loads nothing. Retiring a react is `"retired": true` on its entry.
func runReacts(ctx context.Context, args []string) error {
	if len(args) != 2 || args[0] != "load" {
		return errors.New("usage: chat reacts load <manifest.json>")
	}
	st, err := postgres.Open(ctx, pgURL())
	if err != nil {
		return err
	}
	defer st.Close()
	return reactsLoad(ctx, st, args[1], os.Stdout)
}

// reactsLoad loads one manifest file into st and reports how many reacts it held (split from
// runReacts for tests).
func reactsLoad(ctx context.Context, st *postgres.Pool, path string, out io.Writer) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	as, err := reaction.ParseManifest(b)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	if err := st.UpsertReacts(ctx, as); err != nil {
		return err
	}
	fmt.Fprintf(out, "loaded %d reacts\n", len(as))
	return nil
}
