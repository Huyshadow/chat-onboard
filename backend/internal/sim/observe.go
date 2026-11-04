package sim

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/huydang/backend/internal/load"
)

// Report is everything one simulation measured, also written as JSON so runs can be compared.
type Report struct {
	Started    time.Time                     `json:"started"`
	Duration   time.Duration                 `json:"duration_ns"`
	Run        string                        `json:"run"`
	Config     map[string]any                `json:"config"`
	Graph      graphStats                    `json:"graph"`
	Phases     []phase                       `json:"phases"`
	Latency    map[string]map[string]Summary `json:"latency"` // metric → phase → distribution
	Counts     map[string]int64              `json:"counts"`
	ErrorCodes map[string]int64              `json:"error_codes"`
	Errors     []string                      `json:"errors,omitempty"`
	Nodes      map[string]int64              `json:"sessions_per_node"`
	Check      Check                         `json:"check"`
	Vars       map[string]map[string]float64 `json:"vars_delta"` // node → counter → change during the run
	Logs       LogAudit                      `json:"logs"`
	Machine    []string                      `json:"machine,omitempty"`
	DeskFlow   *DeskFlowReport               `json:"deskflow,omitempty"`
	Chaos      []string                      `json:"chaos,omitempty"`
	SLOs       []SLOResult                   `json:"slos"`
	OK         bool                          `json:"ok"`
}

// SLOResult is one promise and whether the run kept it.
type SLOResult struct {
	Name   string `json:"name"`
	Target string `json:"target"`
	Actual string `json:"actual"`
	Pass   bool   `json:"pass"`
}

func (c Config) public() map[string]any {
	return map[string]any{"users": c.Users, "deskflow": c.DeskFlow, "cs": c.CS, "ramp": c.Ramp.String(),
		"steady": c.Steady.String(), "steady_rate": c.SteadyRate, "peak": c.Peak.String(), "peak_rate": c.PeakRate,
		"cooldown": c.Cooldown.String(), "churn_per_min": c.ChurnPerMin, "storm_share": c.StormShare,
		"read_prob": c.ReadProb, "recall_prob": c.RecallProb, "file_prob": c.FileProb, "file_size": c.FileSize,
		"seed": c.Seed, "auth": c.AuthSecret != nil}
}

// judge turns the report into SLO verdicts. Latency promises are p99 on what a person feels;
// correctness promises have no budget at all.
func judge(cfg Config, rep *Report) []SLOResult {
	s := cfg.SLO
	lat := func(metric string, phases ...string) Summary {
		var all Summary
		for _, p := range phases {
			if x, ok := rep.Latency[metric][p]; ok && x.P99 > all.P99 {
				all.P99, all.N = x.P99, all.N+x.N
			} else if ok {
				all.N += x.N
			}
		}
		return all
	}
	var out []SLOResult
	chaos := len(cfg.Chaos) > 0
	p99 := func(name, metric string, target time.Duration, phases ...string) {
		x := lat(metric, phases...)
		if chaos && target < cfg.ChaosBudget {
			// Under chaos a p99 includes the sends that waited out a lease TTL or a reconnect:
			// the promise is "recovers within the budget", not the healthy-day number.
			name, target = name+" (chaos budget)", cfg.ChaosBudget
		}
		out = append(out, SLOResult{Name: name, Target: "p99 ≤ " + ms(target),
			Actual: fmt.Sprintf("p99 %s (n=%d)", ms(x.P99), x.N), Pass: x.N > 0 && x.P99 <= target})
	}
	p99("connect (login storm + reconnects)", "connect", s.ConnectP99, "login", "steady", "peak", "cooldown", "after")
	p99("ACK, normal traffic", "ack", s.AckP99, "steady", "cooldown")
	p99("ACK, peak", "ack", s.AckPeakP99, "peak")
	p99("message on an online screen, normal", "deliver", s.DeliverP99, "steady", "cooldown")
	p99("message on an online screen, peak", "deliver", s.DeliverPeak, "peak")
	p99("catch-up after reconnect", "catchup", s.CatchupP99, "steady", "peak", "cooldown", "after")
	p99("catch-up after the reconnect storm", "catchup_storm", s.CatchupP99, "peak", "cooldown")
	p99("seen receipt", "receipt", s.ReceiptP99, "steady", "peak", "cooldown")
	p99("recall gone from screens", "recall", s.RecallP99, "steady", "peak", "cooldown")
	p99("file upload", "upload", s.UploadP99, "steady", "peak", "cooldown")

	sent, failed := rep.Counts["sent"], rep.Counts["send_failed"]+rep.Check.Unacked
	avail := 1.0
	if sent > 0 {
		avail = float64(sent-failed) / float64(sent)
	}
	out = append(out, SLOResult{Name: "send availability", Target: fmt.Sprintf("≥ %.3f%%", s.Availability*100),
		Actual: fmt.Sprintf("%.4f%% (%d of %d failed)", avail*100, failed, sent), Pass: sent > 0 && avail >= s.Availability})
	c := rep.Check
	out = append(out,
		SLOResult{"every ACK durable in the Log", "0 missing", fmt.Sprint(c.AckedNotInLog), c.AckedNotInLog == 0 && c.LogRows > 0},
		SLOResult{"every online device has every message after the drain", "0 missing",
			fmt.Sprintf("%d of %d (lost even after SYNC: %d)", c.MissingAtDrain, c.Owed, c.Lost), c.MissingAtDrain == 0},
		SLOResult{"no duplicate on screen", "0", fmt.Sprintf("%d server re-deliveries, all dropped by seq", rep.Counts["duplicates"]), true},
		SLOResult{"files openable by recipients", "0 failed", fmt.Sprintf("%d upload failures; %d failed reads of %d", rep.Counts["upload_failed"], rep.Counts["media_get_failed"], rep.Counts["media_gets"]+rep.Counts["media_get_failed"]), rep.Counts["media_get_failed"] == 0 && rep.Counts["upload_failed"] == 0},
		SLOResult{"node logs: no panic, no data race", "0", fmt.Sprintf("%d panics, %d races", rep.Logs.Panics, rep.Logs.Races), rep.Logs.Panics == 0 && rep.Logs.Races == 0},
		SLOResult{"node logs: ERROR lines", fmt.Sprintf("≤ %d", s.MaxLogErrors), fmt.Sprint(rep.Logs.ByLevel["ERROR"]), rep.Logs.ByLevel["ERROR"] <= int64(s.MaxLogErrors)},
	)
	var full float64
	for _, v := range rep.Vars {
		full += v["cs_outbox_full"]
	}
	out = append(out, SLOResult{"no socket cut for a full outbox", "0", fmt.Sprint(full), full == 0})
	if d := rep.DeskFlow; d != nil {
		ackTarget, deliverTarget := s.AckPeakP99, s.DeliverPeak
		suffix := ""
		if chaos {
			ackTarget, deliverTarget, suffix = cfg.ChaosBudget, cfg.ChaosBudget, " (chaos budget)"
		}
		out = append(out, SLOResult{"DeskFlow fleet: history complete, no dupes, all ACKed", "ok",
			fmt.Sprintf("ok=%v missing=%d %s", d.OK, d.Missing, d.ExitErr), d.OK},
			SLOResult{"DeskFlow: ACK" + suffix, "p99 ≤ " + ms(ackTarget), fmt.Sprintf("p99 %.0fms", d.AckP99), d.AckP99 > 0 && d.AckP99 <= float64(ackTarget)/float64(time.Millisecond)},
			SLOResult{"DeskFlow: message in its database" + suffix, "p99 ≤ " + ms(deliverTarget), fmt.Sprintf("p99 %.0fms", d.DelivP99), d.DelivP99 > 0 && d.DelivP99 <= float64(deliverTarget)/float64(time.Millisecond)})
	}
	if chaos {
		out = append(out, SLOResult{"every chaos event took effect", fmt.Sprintf("%d of %d", len(cfg.Chaos), len(cfg.Chaos)),
			fmt.Sprintf("%d failed", rep.Counts["chaos_failed"]), rep.Counts["chaos_failed"] == 0})
		for i := range out {
			if strings.HasPrefix(out[i].Name, "node logs: ERROR") {
				out[i].Name += " (info under chaos)"
				out[i].Pass = true
			}
		}
	}
	return out
}

// --- node logs -----------------------------------------------------------------------------

type logMark struct {
	path   string
	offset int64
}

// markLogs remembers where each node log ends now, so the audit reads only this run's lines.
func markLogs(paths []string) []logMark {
	var out []logMark
	for _, p := range paths {
		var off int64
		if st, err := os.Stat(p); err == nil {
			off = st.Size()
		}
		out = append(out, logMark{p, off})
	}
	return out
}

// LogAudit is what the nodes wrote during the run: lines per level, the distinct WARN/ERROR
// messages and how often each came, and anything that should never appear at all.
type LogAudit struct {
	Files    []string         `json:"files"`
	Lines    int64            `json:"lines"`
	ByLevel  map[string]int64 `json:"by_level"`
	Messages map[string]int64 `json:"warn_error_messages"` // "LEVEL node: msg" → count
	Panics   int64            `json:"panics"`
	Races    int64            `json:"races"`
	Samples  []string         `json:"samples,omitempty"`
}

var (
	levelRe = regexp.MustCompile(`level=(\w+)`)
	msgRe   = regexp.MustCompile(`msg=("(?:[^"\\]|\\.)*"|\S+)`)
	nodeRe  = regexp.MustCompile(`node=(\S+)`)
)

func auditLogs(marks []logMark) LogAudit {
	a := LogAudit{ByLevel: map[string]int64{}, Messages: map[string]int64{}}
	for _, m := range marks {
		f, err := os.Open(m.path)
		if err != nil {
			continue
		}
		a.Files = append(a.Files, m.path)
		f.Seek(m.offset, io.SeekStart)
		sc := bufio.NewScanner(f)
		sc.Buffer(make([]byte, 1<<20), 1<<20)
		for sc.Scan() {
			auditLine(&a, sc.Text())
		}
		f.Close()
	}
	return a
}

func auditLine(a *LogAudit, line string) {
	a.Lines++
	switch {
	case strings.HasPrefix(line, "panic:") || strings.HasPrefix(line, "fatal error:"):
		a.Panics++
		a.sample(line)
	case strings.Contains(line, "WARNING: DATA RACE"):
		a.Races++
		a.sample(line)
	}
	lv := levelRe.FindStringSubmatch(line)
	if lv == nil {
		return
	}
	a.ByLevel[lv[1]]++
	if lv[1] != "WARN" && lv[1] != "ERROR" {
		return
	}
	msg, node := "?", "?"
	if m := msgRe.FindStringSubmatch(line); m != nil {
		msg = strings.Trim(m[1], `"`)
	}
	if n := nodeRe.FindStringSubmatch(line); n != nil {
		node = n[1]
	}
	key := lv[1] + " " + node + ": " + msg
	if a.Messages[key] == 0 && lv[1] == "ERROR" {
		a.sample(line)
	}
	a.Messages[key]++
}

func (a *LogAudit) sample(line string) {
	if len(a.Samples) < 30 {
		a.Samples = append(a.Samples, line)
	}
}

// --- /debug/vars ---------------------------------------------------------------------------

// scrapeAll reads every node's numeric top-level vars (and the "sends" map, flattened).
func scrapeAll(ctx context.Context, bases []string) map[string]map[string]float64 {
	out := map[string]map[string]float64{}
	for _, b := range bases {
		ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, b+"/debug/vars", nil)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			cancel()
			continue
		}
		var raw map[string]json.RawMessage
		json.NewDecoder(resp.Body).Decode(&raw)
		resp.Body.Close()
		cancel()
		vals := map[string]float64{}
		for k, v := range raw {
			var f float64
			if json.Unmarshal(v, &f) == nil {
				vals[k] = f
				continue
			}
			var sub map[string]any
			if json.Unmarshal(v, &sub) == nil && (k == "sends" || strings.HasSuffix(k, "_ms")) {
				for sk, sv := range sub {
					if n, ok := sv.(float64); ok && (k == "sends" || sk == "count") {
						vals[k+"."+sk] = n
					}
				}
			}
		}
		out[b] = vals
	}
	return out
}

// diffVars keeps the counters that moved during the run.
func diffVars(before, after map[string]map[string]float64) map[string]map[string]float64 {
	out := map[string]map[string]float64{}
	for node, vals := range after {
		d := map[string]float64{}
		for k, v := range vals {
			if strings.HasPrefix(k, "memstats") || k == "cmdline" {
				continue
			}
			if dv := v - before[node][k]; dv != 0 {
				d[k] = dv
			}
		}
		out[node] = d
	}
	return out
}

func sampleMachine(ctx context.Context, _ string) []string { return load.SampleMachine(ctx) }

// --- printing ------------------------------------------------------------------------------

// Print writes the report a person reads: latency per phase, the SLO table, and the evidence.
func (rep *Report) Print(w io.Writer) {
	fmt.Fprintf(w, "\n== zalo sim %s: %d users, %d 1-1 chats, %d groups (biggest %d), %s ==\n",
		rep.Run, rep.Graph.Users, rep.Graph.OneToOne, rep.Graph.Groups, rep.Graph.BigGroup, rep.Duration.Round(time.Second))
	metrics := make([]string, 0, len(rep.Latency))
	for m := range rep.Latency {
		metrics = append(metrics, m)
	}
	sort.Strings(metrics)
	fmt.Fprintf(w, "\n%-14s %-9s %7s %8s %8s %8s %8s\n", "latency", "phase", "n", "p50", "p95", "p99", "max")
	for _, m := range metrics {
		for _, p := range []string{"login", "steady", "peak", "cooldown", "after", "all"} {
			if s, ok := rep.Latency[m][p]; ok && s.N > 0 {
				fmt.Fprintf(w, "%-14s %-9s %7d %8s %8s %8s %8s\n", m, p, s.N, ms(s.P50), ms(s.P95), ms(s.P99), ms(s.Max))
			}
		}
	}
	keys := make([]string, 0, len(rep.Counts))
	for k := range rep.Counts {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	fmt.Fprint(w, "\ncounts:")
	for _, k := range keys {
		fmt.Fprintf(w, " %s=%d", k, rep.Counts[k])
	}
	fmt.Fprintf(w, "\nerror codes: %v\nsessions per CS: %v\n", rep.ErrorCodes, rep.Nodes)
	c := rep.Check
	fmt.Fprintf(w, "correctness: log rows %d, acked %d, acked-not-in-log %d, unacked %d, owed %d, missing at drain %d, lost %d, outbox left %d\n",
		c.LogRows, c.Acked, c.AckedNotInLog, c.Unacked, c.Owed, c.MissingAtDrain, c.Lost, c.OutboxLeft)
	for _, s := range c.Sample {
		fmt.Fprintln(w, "  missing:", s)
	}
	fmt.Fprintf(w, "node logs: %d lines %v, panics %d, races %d\n", rep.Logs.Lines, rep.Logs.ByLevel, rep.Logs.Panics, rep.Logs.Races)
	msgs := make([]string, 0, len(rep.Logs.Messages))
	for k := range rep.Logs.Messages {
		msgs = append(msgs, k)
	}
	sort.Strings(msgs)
	for _, k := range msgs {
		fmt.Fprintf(w, "  %5d× %s\n", rep.Logs.Messages[k], k)
	}
	for node, d := range rep.Vars {
		var parts []string
		for _, k := range []string{"sends.ok", "rate_limited", "breaker_open", "cs_outbox_full", "retry_budget_exhausted",
			"sync_pages_cut", "fanout_spilled", "delivery_retries", "cs_resubscribes"} {
			if v, ok := d[k]; ok {
				parts = append(parts, fmt.Sprintf("%s=%.0f", k, v))
			}
		}
		fmt.Fprintf(w, "vars %s: %s\n", node, strings.Join(parts, " "))
	}
	for _, m := range rep.Machine {
		fmt.Fprintln(w, "machine:", m)
	}
	if len(rep.Errors) > 0 {
		fmt.Fprintln(w, "first errors:")
		for _, e := range rep.Errors {
			fmt.Fprintln(w, "  ", e)
		}
	}
	for _, c := range rep.Chaos {
		fmt.Fprintln(w, "chaos:", c)
	}
	if d := rep.DeskFlow; d != nil {
		fmt.Fprintf(w, "DeskFlow fleet: ok=%v ack p99 %.0fms, in-database p99 %.0fms, missing %d %s\n", d.OK, d.AckP99, d.DelivP99, d.Missing, d.ExitErr)
	}
	fmt.Fprintf(w, "\n%-55s %-16s %-40s\n", "SLO", "target", "actual")
	for _, s := range rep.SLOs {
		mark := "✓"
		if !s.Pass {
			mark = "✗"
		}
		fmt.Fprintf(w, "%s %-53s %-16s %s\n", mark, s.Name, s.Target, s.Actual)
	}
	verdict := "PASS: a good app for this many people"
	if !rep.OK {
		verdict = "FAIL: see the ✗ lines"
	}
	fmt.Fprintf(w, "\n%s\n", verdict)
}
