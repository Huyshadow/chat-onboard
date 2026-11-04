//go:build e2e

package e2e

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
)

// TestDeskFlowLive runs DeskFlow's live lab (SRC/deskflow/tests/lab/zalo-live.lab.ts) against this
// suite's isolated stack: DeskFlow's real chat runtime, speaking protocol v1, through a real CS
// and core. It is the integration check between the two repos: byte-cut SYNC pages, ref-less SYNC
// errors, the v1 rewrite of rate_limited and of recalls, and the media URL from HELLO_OK.
// DESKFLOW_DIR overrides where DeskFlow is (default: the sibling directory); without it, skip.
func TestDeskFlowLive(t *testing.T) {
	dir := os.Getenv("DESKFLOW_DIR")
	if dir == "" {
		dir = filepath.Join(filepath.Dir(root), "deskflow")
	}
	lab := filepath.Join(dir, "tests", "lab", "zalo-live.lab.ts")
	if _, err := os.Stat(lab); err != nil {
		t.Skipf("DeskFlow lab not found at %s: the DeskFlow integration check did NOT run", lab)
	}
	c := newCluster(t, "direct")
	c.up()
	cmd := exec.Command("pnpm", "exec", "vitest", "run", "--config", "vitest.lab.config.ts", "tests/lab/zalo-live.lab.ts")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"ZALO_CLONE_DIR="+root,
		"ZALO_CS_PORT="+strconv.Itoa(csPort(1)),
		"ZALO_CORE_URL="+coreURL(1),
		"ZALO_PSQL_DB="+e2eDB,
		fmt.Sprintf("ZALO_REDIS_DB=%d", e2eRedisDB),
	)
	out, err := cmd.CombinedOutput()
	t.Logf("DeskFlow lab output:\n%s", tail(string(out), 60))
	if err != nil {
		t.Fatalf("DeskFlow's live lab failed against the hardened stack: %v", err)
	}
}
