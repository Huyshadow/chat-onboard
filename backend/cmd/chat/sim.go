package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/huydang/backend/internal/tools/sim"
)

// runSim runs `chat sim`, a day in the life of N people against a running cluster (see README
// "A day in the life"), prints the SLO table and writes the full report next to the demo's logs.
// It exits non-zero when any SLO fails, so scripts/qa.sh can gate on it.
func runSim(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("sim", flag.ExitOnError)
	csAddrs := fs.String("cs", "127.0.0.1:7001,127.0.0.1:7002", "comma-separated CS addresses")
	cores := fs.String("cores", "http://127.0.0.1:8001,http://127.0.0.1:8002", "core base URLs (media, /debug/vars)")
	admin := fs.String("admin", "http://127.0.0.1:9101,http://127.0.0.1:9102", "CS admin base URLs (/debug/vars)")
	users := fs.Int("users", 1000, "simulated people (DeskFlow ones included)")
	seed := fs.Int64("seed", 1, "graph and behaviour seed")
	ramp := fs.Duration("ramp", 20*time.Second, "login storm: everyone connects within this")
	steady := fs.Duration("steady", 2*time.Minute, "normal traffic")
	steadyRate := fs.Float64("steady-rate", 0.05, "messages/s per online user, normal")
	peak := fs.Duration("peak", time.Minute, "evening peak")
	peakRate := fs.Float64("peak-rate", 0.2, "messages/s per online user at peak")
	cooldown := fs.Duration("cooldown", 30*time.Second, "normal traffic again after the peak")
	churn := fs.Float64("churn", 0.05, "share of online users going offline per minute")
	storm := fs.Float64("storm", 0.3, "share of sockets dropped at once mid-peak")
	files := fs.Float64("files", 0.01, "share of actions that send a file")
	recalls := fs.Float64("recalls", 0.01, "share of actions that recall a message")
	drain := fs.Duration("drain", 45*time.Second, "max wait for ACKs, deliveries and catch-ups after sending stops")
	deskflow := fs.Int("deskflow", 0, "users played by DeskFlow chat runtimes (needs --deskflow-dir)")
	deskflowDir := fs.String("deskflow-dir", "../deskflow", "the DeskFlow checkout")
	logs := fs.String("logs", ".run/core-1.log,.run/core-2.log,.run/core-3.log,.run/cs-1.log,.run/cs-2.log", "node logs to audit")
	maxErrors := fs.Int("max-log-errors", 0, "ERROR lines the nodes may write during the run")
	chaos := fs.String("chaos", "", `failures during the peak via scripts/demo.sh, e.g. "10s:kill cs-2,20s:start cs-2"`)
	budget := fs.Duration("chaos-budget", 10*time.Second, "under --chaos, the p99 every latency SLO is held to")
	out := fs.String("out", "", "JSON report path (default .run/sim-<time>.json)")
	fs.Parse(args)

	events, err := sim.ParseChaos(*chaos)
	if err != nil {
		return err
	}
	slo := sim.DefaultSLO
	slo.MaxLogErrors = *maxErrors
	chatDir, _ := os.Getwd()
	pgDB := "chat"
	if i := strings.LastIndex(pgURL(), "/"); i >= 0 {
		pgDB = strings.SplitN(pgURL()[i+1:], "?", 2)[0]
	}
	dir := *deskflowDir
	if *deskflow > 0 {
		dir, _ = filepath.Abs(dir)
	}
	rep, err := sim.Run(ctx, sim.Config{CS: strings.Split(*csAddrs, ","), Cores: strings.Split(*cores, ","),
		Admin: strings.Split(*admin, ","), PG: pgURL(), Users: *users, Seed: *seed, Ramp: *ramp, Steady: *steady,
		SteadyRate: *steadyRate, Peak: *peak, PeakRate: *peakRate, Cooldown: *cooldown, ChurnPerMin: *churn,
		StormShare: *storm, FileProb: *files, RecallProb: *recalls, Drain: *drain, DeskFlow: *deskflow,
		DeskFlowDir: dir, ChatDir: chatDir, PGDatabase: pgDB, Logs: strings.Split(*logs, ","), SLO: slo,
		Chaos: events, ChaosBudget: *budget, AuthSecret: authSecret(), Log: os.Stdout})
	if err != nil {
		return err
	}
	rep.Print(os.Stdout)
	if *out == "" {
		*out = filepath.Join(".run", "sim-"+rep.Started.Format("20060102-150405")+".json")
	}
	if b, err := json.MarshalIndent(rep, "", "  "); err == nil && os.MkdirAll(filepath.Dir(*out), 0o755) == nil {
		if os.WriteFile(*out, b, 0o644) == nil {
			fmt.Println("report:", *out)
		}
	}
	if !rep.OK {
		return errors.New("sim: at least one SLO failed")
	}
	return nil
}
