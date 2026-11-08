// Package machine samples what the laptop spends while a measurement tool runs. `chat load` and
// `chat sim` both print it next to their latency numbers, and neither tool may import the other,
// so the sampler lives here.
package machine

import (
	"context"
	"fmt"
	"os/exec"
	"sort"
	"strings"
)

// Sample snapshots what the laptop spends under load: each container's CPU and memory
// (docker stats) and each chat process's CPU and memory (ps). The load generator runs on the
// same machine and competes for the same cores, so it is listed too.
func Sample(ctx context.Context) []string {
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
			if len(f) < 4 || !strings.HasSuffix(f[2], "chat") {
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
