package load

import (
	"context"
	"fmt"
	"io"
	"os/exec"
	"sort"
	"strings"
	"time"
)

// sampleMachine snapshots what the laptop spends under load: each container's CPU and memory
// (docker stats) and each zalo process's CPU and memory (ps). The load generator runs on the
// same machine and competes for the same cores, so it is listed too.
func sampleMachine(ctx context.Context) []string {
	var out []string
	if b, err := exec.CommandContext(ctx, "docker", "stats", "--no-stream", "--format",
		"{{.Name}}\tcpu {{.CPUPerc}}\tmem {{.MemUsage}}").Output(); err == nil {
		for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
			if l != "" {
				out = append(out, strings.ReplaceAll(strings.TrimPrefix(l, "backend-"), "\t", "  "))
			}
		}
	}
	if b, err := exec.CommandContext(ctx, "ps", "-axo", "%cpu=,rss=,args=").Output(); err == nil {
		for _, l := range strings.Split(string(b), "\n") {
			f := strings.Fields(l)
			if len(f) < 4 || !strings.HasSuffix(f[2], "zalo") {
				continue
			}
			name := f[3]
			for k := 4; k+1 < len(f); k++ {
				if f[k] == "--node" {
					name = f[k+1]
				}
			}
			var rss int
			fmt.Sscan(f[1], &rss)
			out = append(out, fmt.Sprintf("%s  cpu %s%%  rss %dMiB", name, f[0], rss/1024))
		}
	}
	sort.Strings(out)
	return out
}

// progressLine is the one line printed as each step is judged.
func progressLine(i, n int, sr StepReport) string {
	mark := "✓"
	if !sr.Pass {
		mark = "✗ " + sr.Why
	}
	return fmt.Sprintf("step %d/%d  %6.0f msg/s  sent %d  acked %d  ack p50 %s p99 %s  deliver p99 %s  errors %d  backlog %d  %s",
		i+1, n, sr.Target, sr.Sent, sr.Acked, ms(sr.Ack.P50), ms(sr.Ack.P99), ms(sr.Deliver.P99),
		errCount(sr), sr.Backlog, mark)
}

// Print writes the final report: the step table, the machine samples, the correctness check,
// and the knee.
func (rep *Report) Print(w io.Writer) {
	if !rep.ValidTiming() {
		fmt.Fprintln(w, "INVALID TIMING: host sleep or wall-clock discontinuity; latency and capacity verdicts are invalid")
	}
	fmt.Fprintf(w, "\n%d users · conversations of %d · CS %s\n\n", rep.Users, rep.ConvSize, strings.Join(rep.CS, ","))
	fmt.Fprintf(w, "%8s %9s %8s %8s %8s %8s %8s %9s %9s %7s %7s  %s\n",
		"target/s", "acked/s", "ack p50", "p95", "p99", "max", "dlv p50", "dlv p99", "dlv max", "errors", "backlog", "verdict")
	for _, s := range rep.Steps {
		v := "pass"
		if !s.Pass {
			v = "FAIL: " + s.Why
		}
		fmt.Fprintf(w, "%8.0f %9.1f %8s %8s %8s %8s %8s %9s %9s %7d %7d  %s\n",
			s.Target, s.Rate, ms(s.Ack.P50), ms(s.Ack.P95), ms(s.Ack.P99), ms(s.Ack.Max),
			ms(s.Deliver.P50), ms(s.Deliver.P99), ms(s.Deliver.Max), errCount(s), s.Backlog, v)
	}
	for _, s := range rep.Steps {
		if len(s.Errors) > 0 || s.Dropped > 0 {
			fmt.Fprintf(w, "  %.0f/s errors: %v dropped by the load generator: %d\n", s.Target, s.Errors, s.Dropped)
		}
	}
	for _, s := range rep.Steps {
		if len(s.Machine) > 0 {
			fmt.Fprintf(w, "\nmachine at %.0f msg/s (mid-step):\n", s.Target)
			for _, l := range s.Machine {
				fmt.Fprintf(w, "  %s\n", l)
			}
		}
	}
	c := rep.Check
	fmt.Fprintf(w, "\ncorrectness: acked %d · owed deliveries %d · live %d · via SYNC %d · LOST %d · duplicates %d\n",
		c.Acked, c.Owed, c.Live, c.ViaSync, c.Lost, c.Duplicates)
	fmt.Fprintf(w, "             unacked %d · failed %d · Log rows %d · outbox left %d · reconnects %d  →  %s\n",
		c.Unacked, c.Failed, c.LogRows, c.OutboxLeft, c.Disconnects, okText(c.OK))
	if rep.Knee > 0 {
		fmt.Fprintf(w, "\nknee: %.0f msg/s is the highest step that met the SLO on this machine\n", rep.Knee)
	} else {
		fmt.Fprintln(w, "\nknee: no step met the SLO")
	}
}

func errCount(s StepReport) int64 {
	n := s.Dropped
	for _, v := range s.Errors {
		n += v
	}
	return n
}

func okText(ok bool) string {
	if ok {
		return "OK, nothing lost"
	}
	return "NOT OK"
}

// ms prints a latency the way people read them: 0.8ms, 12ms, 1.4s.
func ms(d time.Duration) string {
	switch {
	case d == 0:
		return "-"
	case d < 10*time.Millisecond:
		return fmt.Sprintf("%.1fms", float64(d)/float64(time.Millisecond))
	case d < time.Second:
		return fmt.Sprintf("%dms", d.Milliseconds())
	default:
		return fmt.Sprintf("%.1fs", d.Seconds())
	}
}
