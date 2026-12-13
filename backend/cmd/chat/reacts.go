package main

import (
	"context"
	"errors"
	"flag"
	"io"
	"os"

	"github.com/huydang/backend/internal/core/adapters/filesystem"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	appmedia "github.com/huydang/backend/internal/core/application/media"
	"github.com/huydang/backend/internal/core/application/reactload"
)

// runReacts is `chat reacts load [--media-dir DIR] <manifest.json>` (ZL-M9 RC-3): the operator side of
// the react catalogue. It reads a trusted manifest, validates all of it, writes the bytes of every
// part into the media store, and upserts the rows in one transaction; a manifest with one bad entry
// or one file that does not match its sha256 loads nothing. Retiring a react is `"retired": true`
// on its entry. --media-dir defaults like core's (env CHAT_MEDIA, else .run/media): the loader and
// the cores must share it.
func runReacts(ctx context.Context, args []string) error {
	const usage = "usage: chat reacts load [--media-dir DIR] <manifest.json>"
	if len(args) < 1 || args[0] != "load" {
		return errors.New(usage)
	}
	fs := flag.NewFlagSet("reacts load", flag.ContinueOnError)
	mediaDir := fs.String("media-dir", env("CHAT_MEDIA", ".run/media"), "where file bytes live; every core must share it")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New(usage)
	}
	st, err := postgres.Open(ctx, pgURL())
	if err != nil {
		return err
	}
	defer st.Close()
	return reactsLoad(ctx, st, filesystem.NewBlobs(*mediaDir), fs.Arg(0), os.Stdout)
}

// reactsLoad loads one manifest file into st (see reactload.Load); kept as the CLI's entry point.
func reactsLoad(ctx context.Context, st *postgres.Pool, blobs appmedia.Blobs, path string, out io.Writer) error {
	return reactload.Load(ctx, st, blobs, path, out)
}
