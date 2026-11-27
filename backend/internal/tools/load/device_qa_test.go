package load

import (
	"bytes"
	"context"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

func qaDevice() *device {
	r := &runner{cfg: Config{Users: 2, ConvSize: 2}, steps: []*stepStats{{errors: map[string]int64{}}}}
	return newDevice(r, 0)
}

// A final refusal (rejected item: forbidden, bad_request, …) must drop the send for good and count
// it as failed. If it stayed pending, the device would resend a message the server will never
// accept on every reconnect, and the run would never drain. A verdict for an unknown send must not
// touch the counters.
func TestAckBatchRejectedFailsTheSend(t *testing.T) {
	d := qaDevice()
	m := &outMsg{cmid: "c1", step: 0}
	d.pending["c1"], d.order, d.inflight = m, []*outMsg{m}, []*outMsg{m}
	d.onAckBatch(proto.AckBatchMsg{Items: []proto.AckItem{{ClientMsgID: "nope", Status: proto.AckRejected, Code: proto.CodeForbidden}}}, time.Now())
	if len(d.pending) != 1 || d.r.failed.Load() != 0 {
		t.Fatal("a verdict for an unknown send changed state")
	}
	d.inflight = []*outMsg{m}
	d.onAckBatch(proto.AckBatchMsg{Items: []proto.AckItem{{ClientMsgID: "c1", Status: proto.AckRejected, Code: proto.CodeForbidden}}}, time.Now())
	if len(d.pending) != 0 || len(d.order) != 0 || d.r.failed.Load() != 1 || d.r.steps[0].errors[proto.CodeForbidden] != 1 {
		t.Fatalf("pending %d order %d failed %d errors %v", len(d.pending), len(d.order), d.r.failed.Load(), d.r.steps[0].errors)
	}
}

// "retry" committed nothing, so the batch stays pending and goes out AGAIN after zcli's backoff
// (not at once: the first version resent immediately and measured its own retry storm). The
// resend must be the same client_msg_id, or the server could not dedupe it.
func TestAckBatchRetryResendsAfterBackoff(t *testing.T) {
	d := qaDevice()
	srv, cli := net.Pipe()
	defer srv.Close()
	defer cli.Close()
	d.conn, d.online = cli, true
	m := &outMsg{cmid: "c1", step: 0}
	d.pending["c1"], d.order, d.inflight = m, []*outMsg{m}, []*outMsg{m}
	start := time.Now()
	d.onAckBatch(proto.AckBatchMsg{Status: proto.BatchRetry}, time.Now())
	if d.pending["c1"] == nil || d.pending["c1"].retries != 1 || d.r.failed.Load() != 0 {
		t.Fatal("a retry answer dropped the send")
	}
	srv.SetReadDeadline(time.Now().Add(3 * time.Second))
	typ, body, err := proto.ReadFrame(srv)
	if err != nil || typ != proto.SendBatch || !strings.Contains(string(body), `"c1"`) {
		t.Fatalf("resend = %v %s %v", typ, body, err)
	}
	if time.Since(start) < 400*time.Millisecond {
		t.Fatalf("resent after %v, before the backoff floor", time.Since(start))
	}
}

// sleep must wake on cancellation, not sit out the whole duration: a device told to stop during
// a reconnect backoff would otherwise hold the whole run's shutdown.
func TestSleepStopsOnCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	start := time.Now()
	sleep(ctx, 10*time.Second)
	if time.Since(start) > time.Second {
		t.Fatal("sleep ignored a cancelled context")
	}
	start = time.Now()
	sleep(context.Background(), 60*time.Millisecond)
	if time.Since(start) < 50*time.Millisecond {
		t.Fatal("sleep returned early")
	}
}

// The printed report is what an operator reads to find the knee. A failed step must show its
// reason, a lost message must read NOT OK, and a run with no passing step must say so.
func TestPrintReportShowsFailuresAndNoKnee(t *testing.T) {
	rep := &Report{Users: 4, ConvSize: 2, CS: []string{"a", "b"},
		Steps: []StepReport{{Target: 100, Pass: false, Why: "ack p99 over SLO", Errors: map[string]int64{"retry": 3}, Dropped: 2,
			Machine: []string{"cpu 90%"}}},
		Check: Check{Acked: 5, Lost: 1}}
	var buf bytes.Buffer
	rep.Print(&buf)
	out := buf.String()
	for _, want := range []string{"FAIL: ack p99 over SLO", "dropped by the load generator: 2", "cpu 90%", "LOST 1", "NOT OK", "no step met the SLO"} {
		if !strings.Contains(out, want) {
			t.Errorf("report lacks %q:\n%s", want, out)
		}
	}
	rep.Steps[0].Pass, rep.Knee, rep.Check = true, 100, Check{OK: true}
	buf.Reset()
	rep.Print(&buf)
	if !strings.Contains(buf.String(), "OK, nothing lost") || !strings.Contains(buf.String(), "knee: 100 msg/s") {
		t.Fatalf("passing report:\n%s", buf.String())
	}
	if okText(true) == okText(false) {
		t.Fatal("okText does not distinguish")
	}
}

// TestClockDiscontinuityInvalidatesStep rejects latency windows spanning host sleep or clock
// correction: encoded delivery timestamps use wall time while local durations are monotonic.
func TestClockDiscontinuityInvalidatesStep(t *testing.T) {
	cfg := Config{}.withDefaults()
	for _, drift := range []time.Duration{2 * time.Second, -2 * time.Second, 2 * time.Hour} {
		sr := StepReport{Sent: 1, Ack: Summary{N: 1}, Deliver: Summary{N: 1}, ClockDrift: drift}
		if ok, why := verdict(cfg, sr, 0); ok || !strings.Contains(why, "invalid timing") {
			t.Fatalf("drift %v accepted: ok=%v why=%q", drift, ok, why)
		}
	}
	if ok, why := verdict(cfg, StepReport{Sent: 1, ClockDrift: time.Millisecond}, 0); !ok {
		t.Fatalf("ordinary clock jitter refused: %s", why)
	}
}

// TestReportClockDiscontinuityAlsoRejectsDrain checks pauses outside a sending window too:
// delayed DELIVERs collected during drain still use encoded wall-clock timestamps.
func TestReportClockDiscontinuityAlsoRejectsDrain(t *testing.T) {
	for _, rep := range []Report{{ClockDrift: time.Minute}, {Steps: []StepReport{{ClockDrift: -time.Minute}}}} {
		if rep.ValidTiming() {
			t.Fatal("clock discontinuity accepted")
		}
		var out bytes.Buffer
		rep.Print(&out)
		if !strings.Contains(out.String(), "INVALID TIMING") {
			t.Fatal("invalid report looks like a usable capacity measurement")
		}
	}
}
