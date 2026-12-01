package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/tools/load"
)

// runLoad runs the stress test against a running cluster (see README "Load and stress test")
// and writes the report as JSON next to the demo's logs, so two runs can be compared.
func runLoad(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("load", flag.ExitOnError)
	csAddrs := fs.String("cs", "127.0.0.1:7001,127.0.0.1:7002", "comma-separated CS addresses")
	steps := fs.String("steps", "50,100,200,400,800,1600", "target send rates in messages/s, one step each")
	stepDur := fs.Duration("step", 20*time.Second, "how long each step sends")
	users := fs.Int("users", 0, "simulated users (0: enough to stay at 10 sends/s per device at the top step)")
	convSize := fs.Int("conv-size", 2, "members per conversation (2 = 1-1 chats; more = groups, fan-out ×(n-1))")
	body := fs.Int("body", 64, "bytes per message body")
	slo := fs.Duration("slo", 500*time.Millisecond, "a step fails if its ACK p99 is above this")
	dlv := fs.Duration("deliver-slo", time.Second, "a step fails if its push (MSG_BATCH) delivery p99 is above this")
	keep := fs.Bool("keep-going", false, "run every step even after one fails")
	drain := fs.Duration("drain", 30*time.Second, "max wait for ACKs and pushes after the last step")
	res := fs.Bool("machine", true, "sample docker stats and the chat processes mid-step")
	out := fs.String("out", "", "JSON report path (default .run/load-<time>.json)")
	fs.Parse(args)
	if *convSize > chat.MaxGroupMembers {
		return fmt.Errorf("--conv-size %d is above the %d-member cap", *convSize, chat.MaxGroupMembers)
	}

	var rates []float64
	for _, s := range strings.Split(*steps, ",") {
		r, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
		if err != nil || r <= 0 {
			return fmt.Errorf("bad --steps value %q", s)
		}
		rates = append(rates, r)
	}
	rep, err := load.Run(ctx, load.Config{CS: strings.Split(*csAddrs, ","), PG: pgURL(), Users: *users, ConvSize: *convSize,
		Steps: rates, StepDur: *stepDur, BodySize: *body, SLOP99: *slo, DeliverP99: *dlv, KeepGoing: *keep,
		Drain: *drain, Resources: *res, Log: os.Stdout, AuthSecret: authSecret()})
	if err != nil {
		return err
	}
	rep.Print(os.Stdout)
	if *out == "" {
		*out = filepath.Join(".run", "load-"+rep.Started.Format("20060102-150405")+".json")
	}
	if b, err := json.MarshalIndent(rep, "", "  "); err == nil && os.MkdirAll(filepath.Dir(*out), 0o755) == nil {
		if os.WriteFile(*out, b, 0o644) == nil {
			fmt.Println("report:", *out)
		}
	}
	if !rep.ValidTiming() {
		return errors.New("load run has invalid timing: host sleep or wall-clock discontinuity")
	}
	if !rep.Check.OK {
		return errors.New("load run lost or left unACKed messages; see the correctness line")
	}
	return nil
}
