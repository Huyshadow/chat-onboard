// Command zalo is the single binary of the clone. One binary with roles keeps the build and
// the demo simple; in production each role would be its own deployable.
//
//	zalo migrate
//	zalo core --node core-1 --listen 127.0.0.1:8001 [--advertise URL] [--media-dir .run/media]
//	zalo cs   --node cs-1   --listen 127.0.0.1:7001 --core http://127.0.0.1:8001,http://127.0.0.1:8002 [--media URL]
//	zalo cli  --user alice  --device phone --cs 127.0.0.1:7001,127.0.0.1:7002 [--window 8] [--lag 60ms]
//	zalo core ... [--bus direct|kafka] [--kafka host:port,...] [--topic-prefix p] [--chaos-crash-after-publish]
//	zalo kafka init | status | poison [conv] | dlq redrive | replay --conv N [--since 10m] [--deliver]
//	zalo stats [--kafka ...] [--topic-prefix p]
//	zalo load [--cs a,b] [--steps 50,100,...] [--step 20s] [--conv-size 2] [--users N] [--out file.json]
//
// ZALO_PG and ZALO_REDIS override the connection settings (defaults match docker-compose).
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
		fmt.Fprintln(os.Stderr, "usage: zalo migrate | core | cs | cli | kafka | stats | load | sim | audit | token | slo | cert [flags]")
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
	case "kafka":
		err = runKafka(ctx, os.Args[2:])
	case "stats":
		err = runStats(ctx, os.Args[2:])
	case "load":
		err = runLoad(ctx, os.Args[2:])
	case "sim":
		err = runSim(ctx, os.Args[2:])
	case "audit":
		err = runAudit(ctx, os.Args[2:])
	case "token":
		err = runToken(os.Args[2:], os.Stdout)
	case "slo":
		err = runSLO(ctx, os.Args[2:], os.Stdout)
	case "cert":
		err = runCert(os.Args[2:])
	default:
		err = fmt.Errorf("unknown role %q", os.Args[1])
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "zalo:", err)
		os.Exit(1)
	}
}
