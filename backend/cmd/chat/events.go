package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"

	"github.com/huydang/backend/internal/core/adapters/postgres"
)

// runEvents is `chat events <conv> [--limit n]` (v1/4): every event of one chat in time order, read
// from the read-only conv_events view (messages, recalls and every react op, rejected ones
// included). It is for looking at what happened; nothing writes through it.
func runEvents(ctx context.Context, args []string) error {
	st, err := postgres.Open(ctx, pgURL())
	if err != nil {
		return err
	}
	defer st.Close()
	return events(ctx, st, args, os.Stdout)
}

// eventsUsage is what a bad command line is told.
var eventsUsage = errors.New("usage: chat events <conv> [--limit n]")

// events prints the newest limit (default 50) events of one conversation, oldest first, one per
// line (split from runEvents for tests).
func events(ctx context.Context, st *postgres.Pool, args []string, out io.Writer) error {
	if len(args) == 0 {
		return eventsUsage
	}
	conv, err := strconv.ParseInt(args[0], 10, 64)
	if err != nil || conv <= 0 {
		return eventsUsage
	}
	limit := 50
	switch {
	case len(args) == 1:
	case len(args) == 3 && args[1] == "--limit":
		if limit, err = strconv.Atoi(args[2]); err != nil || limit <= 0 {
			return eventsUsage
		}
	default:
		return eventsUsage
	}
	rows, err := st.ConvEvents(ctx, conv, limit)
	if err != nil {
		return err
	}
	for _, e := range rows {
		line := fmt.Sprintf("%s  %-7s server_id %-5d %s/%s  %s", e.At.Local().Format("15:04:05.000"), e.Kind, e.ServerID,
			e.ActorUser, e.ActorDevice, e.ClientID)
		if e.Kind == "react" {
			line += fmt.Sprintf("  %s %s", e.Op, e.ReactKey)
			if e.ReactLogID > 0 {
				line += fmt.Sprintf("  id %d", e.ReactLogID)
			}
			line += "  " + e.Status
			if e.Code != "" {
				line += " " + e.Code
			}
		}
		fmt.Fprintln(out, line)
	}
	return nil
}
