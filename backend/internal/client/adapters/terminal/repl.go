package terminal

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"

	"github.com/huydang/backend/internal/client/application"
)

// Repl reads commands until quit or EOF and turns each into an engine call.
type Repl struct {
	In    io.Reader
	Out   application.Output
	Eng   *application.Engine
	Files *Files
}

// Run parses commands until quit, EOF or ctx ends.
func (r *Repl) Run(ctx context.Context) error {
	sc := bufio.NewScanner(r.In)
	for sc.Scan() {
		if ctx.Err() != nil {
			return nil
		}
		fields := strings.Fields(sc.Text())
		if len(fields) == 0 {
			continue
		}
		if fields[0] == "quit" {
			return nil
		}
		r.command(fields)
	}
	return sc.Err()
}

// command executes one parsed line.
func (r *Repl) command(f []string) {
	conv := func() (int64, bool) {
		if len(f) < 2 {
			return 0, false
		}
		n, err := strconv.ParseInt(f[1], 10, 64)
		return n, err == nil
	}
	switch f[0] {
	case "send":
		id, ok := conv()
		if !ok || len(f) < 3 {
			r.Out.Printf("usage: send <conv> <text>")
			return
		}
		r.Eng.SendText(id, strings.Join(f[2:], " "))
	case "resend":
		r.Eng.Resend()
	case "read":
		if id, ok := conv(); ok {
			r.Eng.MarkRead(id)
		}
	case "sync", "inbox":
		r.Eng.Sync() // getDifference from this device's pts (v5: no per-conversation SYNC)
	case "history":
		if id, ok := conv(); ok {
			r.Eng.History(id)
		}
	case "burst":
		id, ok := conv()
		n := 0
		if len(f) == 3 {
			n, _ = strconv.Atoi(f[2])
		}
		if !ok || n <= 0 {
			r.Out.Printf("usage: burst <conv> <n>")
			return
		}
		r.Eng.Burst(id, n)
	case "file":
		id, ok := conv()
		if !ok || len(f) < 3 {
			r.Out.Printf("usage: file <conv> <path> [caption]")
			return
		}
		go r.Files.Send(id, f[2], strings.Join(f[3:], " "))
	case "recall":
		id, ok := conv()
		var ref int64
		if len(f) == 3 {
			ref, _ = strconv.ParseInt(f[2], 10, 64)
		}
		if !ok || ref <= 0 {
			r.Out.Printf("usage: recall <conv> <seq>")
			return
		}
		r.Eng.Recall(id, ref)
	case "e2ee", "verify":
		r.e2eeCommand(f)
	default:
		r.Out.Printf("commands: send <conv> <text> | file <conv> <path> [caption] | burst <conv> <n> | recall <conv> <seq> | resend | read <conv> | sync | history <conv> | e2ee <conv> | verify <user> [ok] | quit")
	}
}

// e2eeCommand runs `e2ee <conv>` and `verify <user> [ok]`.
func (r *Repl) e2eeCommand(f []string) {
	cr := r.Eng.Crypto()
	if cr == nil {
		r.Out.Printf("! E2EE not ready (not connected yet, or no media/keys service)")
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	switch {
	case f[0] == "e2ee" && len(f) == 2:
		var conv int64
		if _, err := fmt.Sscan(f[1], &conv); err != nil || conv <= 0 {
			r.Out.Printf("usage: e2ee <conv>")
			return
		}
		since, err := cr.Enable(ctx, conv)
		if err != nil {
			r.Out.Printf("! could not enable E2EE: %v", err)
			return
		}
		r.Out.Printf("🔒 conv %d is end-to-end encrypted from #%d on; the server can't read new messages", conv, since+1)
	case f[0] == "verify" && len(f) >= 2:
		num, changed, err := cr.SafetyNumber(ctx, f[1])
		if err != nil {
			r.Out.Printf("! %v", err)
			return
		}
		if len(f) == 3 && f[2] == "ok" {
			if err := cr.Pin(ctx, f[1]); err != nil {
				r.Out.Printf("! %v", err)
				return
			}
			r.Out.Printf("✓ %s's devices pinned; a new or changed device is refused until you verify again", f[1])
			return
		}
		r.Out.Printf("safety number with %s: %s", f[1], num)
		if changed {
			r.Out.Printf("⚠ it CHANGED since you verified it: %s added, removed or reinstalled a device (or someone added one for them)", f[1])
		}
		r.Out.Printf("  compare it with %s in person or on a call; then: verify %s ok", f[1], f[1])
	default:
		r.Out.Printf("usage: e2ee <conv> | verify <user> [ok]")
	}
}
