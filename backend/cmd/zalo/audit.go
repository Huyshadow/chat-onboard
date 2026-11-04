package main

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/huydang/backend/internal/store"
)

// runAudit is `zalo audit verify | tail [n]` (ZL-M7 A8), the operator side of the hash-chained
// audit log:
//
//	verify  walks the whole chain, prints the row count and the head hash, and exits 1 at the
//	        first row that doesn't verify. Save the head somewhere the database admin can't
//	        write (a ticket, a WORM bucket): a later verify whose chain no longer reaches that
//	        head proves history before it was rewritten.
//	tail    prints the last n records (default 20).
func runAudit(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errors.New("usage: zalo audit verify | tail [n]")
	}
	st, err := store.Open(ctx, pgURL())
	if err != nil {
		return err
	}
	defer st.Close()
	return audit(ctx, st, args, os.Stdout)
}

// audit runs one audit subcommand against st, writing to out (split from runAudit for tests).
func audit(ctx context.Context, st *store.Store, args []string, out io.Writer) error {
	switch args[0] {
	case "verify":
		rep, err := st.VerifyAudit(ctx)
		if err != nil {
			return err
		}
		if rep.BadID != 0 {
			fmt.Fprintf(out, "BROKEN at row %d after %d good rows: %s\n", rep.BadID, rep.Rows, rep.Reason)
			return fmt.Errorf("audit chain broken at row %d", rep.BadID)
		}
		fmt.Fprintf(out, "ok: %d rows, head %s\n", rep.Rows, hex.EncodeToString(rep.Head))
		return nil
	case "tail":
		n := 20
		if len(args) > 1 {
			if _, err := fmt.Sscan(args[1], &n); err != nil || n <= 0 {
				return fmt.Errorf("bad count %q", args[1])
			}
		}
		rows, err := st.AuditTail(ctx, n)
		if err != nil {
			return err
		}
		for _, r := range rows {
			fmt.Fprintf(out, "%6d  %s  %-6s %s/%s  %-15s %s  %s…\n", r.ID, r.At.Local().Format("15:04:05.000"),
				r.Outcome, r.ActorUser, r.ActorDevice, r.Action, r.Object, hex.EncodeToString(r.Hash)[:12])
		}
		return nil
	}
	return fmt.Errorf("unknown audit command %q (verify | tail)", args[0])
}
