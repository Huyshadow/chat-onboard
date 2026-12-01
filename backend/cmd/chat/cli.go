package main

import (
	"context"
	"crypto/tls"
	"flag"
	"os"
	"path/filepath"
	"strings"

	"github.com/huydang/backend/cmd/chat/clientwire"
	appclient "github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/platform/tlsx"
)

// runCLI starts zcli. The state file is per (user, device), like a real install.
func runCLI(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("cli", flag.ExitOnError)
	user := fs.String("user", "alice", "user id")
	device := fs.String("device", "phone", "device id")
	addrs := fs.String("cs", "127.0.0.1:7001,127.0.0.1:7002", "comma-separated CS addresses")
	batch := fs.Int("batch", appclient.MaxBatch, "max messages per SEND_BATCH, one batch in flight per conversation (1 = one at a time)")
	lag := fs.Duration("lag", 0, "simulated one-way network delay on outgoing frames, e.g. 60ms")
	csPick := fs.String("cs-pick", "list", "list = try --cs in the order given; ring = consistent-hash home CS per device (ZL-M7)")
	tlsCA := fs.String("tls-ca", "", "dial the CS over TLS, trusting this certificate (ZL-M8)")
	token := fs.String("token", env("CHAT_TOKEN", ""), "device token from `chat token` (needed when the cluster runs with CHAT_AUTH_SECRET)")
	fs.Parse(args)
	home, _ := os.UserHomeDir()
	var tlsConf *tls.Config
	if *tlsCA != "" {
		var err error
		if tlsConf, err = tlsx.ClientConfig(*tlsCA); err != nil {
			return err
		}
	}
	return clientwire.Run(ctx, clientwire.Options{
		User: *user, Device: *device, Addrs: strings.Split(*addrs, ","),
		StatePath: filepath.Join(home, ".backend", *user+"-"+*device+".json"),
		In:        os.Stdin, Out: os.Stdout, Batch: *batch, Lag: *lag, Token: *token, RingPick: *csPick == "ring", TLS: tlsConf,
	})
}
