// Command chat is the single binary of the clone. One binary with roles keeps the build and
// the demo simple; in production each role would be its own deployable.
//
//	chat migrate
//	chat core --node core-1 --listen 127.0.0.1:8001 [--advertise URL] [--media-dir .run/media]
//	chat cs   --node cs-1   --listen 127.0.0.1:7001 --core http://127.0.0.1:8001,http://127.0.0.1:8002 [--media URL]
//	chat cli  --user alice  --device phone --cs 127.0.0.1:7001,127.0.0.1:7002 [--window 8] [--lag 60ms]
//	chat reacts load manifest.json
//	chat events <conv> [--limit n]
//	chat auth [--listen 127.0.0.1:8100]
//	chat user add <login> [--display name] --password-stdin | disable <login> | enable <login>
//	chat load [--cs a,b] [--steps 50,100,...] [--step 20s] [--conv-size 2] [--users N] [--out file.json]
//
// CHAT_PG and CHAT_REDIS are required, CHAT_REDIS_DB defaults to 0 (backend/.env, loaded by
// run.sh and scripts/demo.sh).
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"
)

// main picks the role from the first argument. SIGINT/SIGTERM cancel ctx, which every role
// treats as "shut down gracefully" (release leases, close sockets).
func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: chat migrate | core | cs | cli | load | sim | audit | reacts | events | token | auth | user | slo | cert [flags]")
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	var err error
	switch os.Args[1] {
	case "migrate":
		err = runMigrate(ctx)
	case "core":
		err = runCore(ctx, os.Args[2:])
	case "cs":
		err = runCS(ctx, os.Args[2:])
	case "cli":
		err = runCLI(ctx, os.Args[2:])
	case "load":
		err = runLoad(ctx, os.Args[2:])
	case "sim":
		err = runSim(ctx, os.Args[2:])
	case "audit":
		err = runAudit(ctx, os.Args[2:])
	case "reacts":
		err = runReacts(ctx, os.Args[2:])
	case "events":
		err = runEvents(ctx, os.Args[2:])
	case "token":
		err = runToken(os.Args[2:], os.Stdout)
	case "auth":
		err = runAuth(ctx, os.Args[2:])
	case "user":
		err = runUser(ctx, os.Args[2:], os.Stdin, os.Stdout)
	case "slo":
		err = runSLO(ctx, os.Args[2:], os.Stdout)
	case "cert":
		err = runCert(os.Args[2:])
	default:
		err = fmt.Errorf("unknown role %q", os.Args[1])
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "chat:", err)
		os.Exit(1)
	}
}
