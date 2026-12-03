package chat_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	"github.com/huydang/backend/internal/platform/observability"
	"github.com/huydang/backend/internal/platform/observability/trace"
)

// lockedBuf is a bytes.Buffer the slog handler and the test can use from different goroutines.
type lockedBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuf) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuf) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// captureLogs sends slog's default logger (debug level, JSON) to a buffer until the test ends. It swaps a
// process global, so a test that uses it must not call t.Parallel.
func captureLogs(t *testing.T) *lockedBuf {
	t.Helper()
	buf := &lockedBuf{}
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return buf
}

// logLine returns the one record whose msg is name (fails if there is none or more than one).
func logLine(t *testing.T, buf *lockedBuf, name string) map[string]any {
	t.Helper()
	var found []map[string]any
	for _, line := range strings.Split(buf.String(), "\n") {
		var rec map[string]any
		if json.Unmarshal([]byte(line), &rec) == nil && rec["msg"] == name {
			found = append(found, rec)
		}
	}
	if len(found) != 1 {
		t.Fatalf("want one %q record, got %d in:\n%s", name, len(found), buf.String())
	}
	return found[0]
}

// postWithTrace is post with a traceparent header, as the CS sends it.
func postWithTrace(t *testing.T, base, path, user, device, tp string, in, out any) {
	t.Helper()
	body, _ := json.Marshal(in)
	req, _ := http.NewRequest(http.MethodPost, base+path, bytes.NewReader(body))
	req.Header.Set(httpchat.HeaderUser, user)
	req.Header.Set(httpchat.HeaderDevice, device)
	req.Header.Set(trace.Header, tp)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if out != nil && resp.StatusCode < 300 {
		json.NewDecoder(resp.Body).Decode(out)
	}
}

// TestReactAppliedLine: a REACT batch that reaches the core leaves one react.applied line carrying the
// trace id the CS sent (so `grep <trace-id>` joins the CS's react.batch to it), the batch size, the
// status, each changed message's highest new seq (msg:seq) and the commit time the ACK carries. An OK batch is debug;
// no message text and no user id is on the line.
func TestReactAppliedLine(t *testing.T) {
	e := newEnv(t)
	core, _ := e.startCore(t, "core-1")
	var ack proto.AckBatchMsg
	post(t, core.URL, "/send_batch", "alice", "phone", proto.SendBatchMsg{ConvID: 1, Items: textItems("rl-1")}, &ack)
	sid := ack.Items[0].ServerID

	buf := captureLogs(t)
	tp := trace.New()
	var rack proto.ReactAckBatchMsg
	postWithTrace(t, core.URL, "/react_batch", "bob", "pc", tp, proto.ReactBatchMsg{Conv: 1, Ops: []proto.ReactOp{
		{ClientReactID: "rl-r1", Msg: sid, Op: "add", Emoji: "like"},
		{ClientReactID: "rl-r2", Msg: sid, Op: "add", Emoji: "heart"}}}, &rack)
	if rack.Status != proto.ReactStatusOK || len(rack.IDs) != 2 || len(rack.Seqs) != 2 ||
		rack.Seqs[0].ClientReactID != "rl-r1" || rack.Seqs[0].Seq <= 0 ||
		rack.Seqs[1].ClientReactID != "rl-r2" || rack.Seqs[1].Seq <= rack.Seqs[0].Seq {
		t.Fatalf("ACK = %+v, want OK with increasing seqs for 2 ids", rack)
	}

	rec := logLine(t, buf, "react.applied")
	if rec["trace_id"] != trace.ID(tp) || !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(rec["trace_id"].(string)) {
		t.Errorf("trace_id = %v, want the CS's %s", rec["trace_id"], trace.ID(tp))
	}
	if rec["level"] != "DEBUG" || rec["status"] != "OK" || rec["conv"] != float64(1) || rec["batch_n"] != float64(2) {
		t.Errorf("level/status/conv/batch_n = %v/%v/%v/%v, want DEBUG/OK/1/2", rec["level"], rec["status"], rec["conv"], rec["batch_n"])
	}
	// The batch wrote two rows of the react log; the changed message is listed with the highest seq (the
	// sequence is global, so the number itself is not fixed).
	if want := fmt.Sprintf("%d:%d", sid, rack.Seqs[1].Seq); rec["msgs"] != want {
		t.Errorf("msgs = %v, want %s", rec["msgs"], want)
	}
	if rec["server_ts"] != float64(rack.ServerTs) || rack.ServerTs == 0 {
		t.Errorf("server_ts = %v, want the ACK's %d", rec["server_ts"], rack.ServerTs)
	}
	for _, k := range []string{"rejected", "signals_enqueued", "db_ms"} {
		if _, ok := rec[k].(float64); !ok {
			t.Errorf("%s = %v, want a number", k, rec[k])
		}
	}
	if line, _ := json.Marshal(rec); strings.Contains(string(line), "bob") || strings.Contains(string(line), "alice") {
		t.Errorf("the line names a user: %s", line)
	}
}

// TestReactAppliedLineNamesReplayedOps: a resend of an applied op is answered from its stored row and changes
// nothing, so its line names the op (`replayed`) and lists no message and no signal: a reader joining ops to
// commits can tell a replay from a second commit.
func TestReactAppliedLineNamesReplayedOps(t *testing.T) {
	e := newEnv(t)
	core, _ := e.startCore(t, "core-1")
	var ack proto.AckBatchMsg
	post(t, core.URL, "/send_batch", "alice", "phone", proto.SendBatchMsg{ConvID: 1, Items: textItems("rl-4")}, &ack)
	sid := ack.Items[0].ServerID

	first := captureLogs(t)
	var rack proto.ReactAckBatchMsg
	postWithTrace(t, core.URL, "/react_batch", "bob", "pc", trace.New(), proto.ReactBatchMsg{Conv: 1, Ops: []proto.ReactOp{
		{ClientReactID: "rl-r4", Msg: sid, Op: "add", Emoji: "like"}}}, &rack)
	if rack.Status != proto.ReactStatusOK || len(rack.IDs) != 1 || len(rack.Seqs) != 1 || rack.Seqs[0].Seq <= 0 {
		t.Fatalf("first ACK = %+v", rack)
	}
	if rec := logLine(t, first, "react.applied"); rec["replayed"] != "" || rec["signals_enqueued"] != float64(1) {
		t.Errorf("first commit: replayed/signals_enqueued = %q/%v, want empty/1", rec["replayed"], rec["signals_enqueued"])
	}

	firstSeq := rack.Seqs[0]

	// Another device changes the message, then bob's ACK-less resend arrives.
	post(t, core.URL, "/react_batch", "alice", "phone", proto.ReactBatchMsg{Conv: 1, Ops: []proto.ReactOp{
		{ClientReactID: "rl-r5", Msg: sid, Op: "add", Emoji: "heart"}}}, &rack)
	second := captureLogs(t)
	var resend proto.ReactAckBatchMsg
	postWithTrace(t, core.URL, "/react_batch", "bob", "pc", trace.New(), proto.ReactBatchMsg{Conv: 1, Ops: []proto.ReactOp{
		{ClientReactID: "rl-r4", Msg: sid, Op: "add", Emoji: "like"}}}, &resend)
	if resend.Status != proto.ReactStatusOK || len(resend.IDs) != 1 || len(resend.Rejected) != 0 ||
		len(resend.Seqs) != 1 || resend.Seqs[0] != firstSeq {
		t.Fatalf("resend ACK = %+v, want OK with original sequence %+v", resend, firstSeq)
	}
	rec := logLine(t, second, "react.applied")
	if rec["replayed"] != "rl-r4" || rec["signals_enqueued"] != float64(0) || rec["msgs"] != "" {
		t.Errorf("resend: replayed/signals_enqueued/msgs = %v/%v/%q, want rl-r4/0/empty", rec["replayed"], rec["signals_enqueued"], rec["msgs"])
	}
}

// TestReactAppliedLineNotOKIsInfo: a batch answered RATE_LIMITED is not routine, so its line is info and
// has no msgs (nothing was decided).
func TestReactAppliedLineNotOKIsInfo(t *testing.T) {
	e := newEnv(t)
	core, _ := e.startCore(t, "core-1")
	var ack proto.AckBatchMsg
	post(t, core.URL, "/send_batch", "alice", "phone", proto.SendBatchMsg{ConvID: 1, Items: textItems("rl-2")}, &ack)
	sid := ack.Items[0].ServerID

	buf := captureLogs(t)
	var rack proto.ReactAckBatchMsg
	post(t, core.URL, "/react_batch", "bob", "pc", proto.ReactBatchMsg{Conv: 1, OverBudgetMs: 500,
		Ops: []proto.ReactOp{{ClientReactID: "rl-r3", Msg: sid, Op: "add", Emoji: "like"}}}, &rack)
	if rack.Status != proto.ReactStatusRateLimited {
		t.Fatalf("ACK = %+v, want RATE_LIMITED", rack)
	}
	rec := logLine(t, buf, "react.applied")
	if rec["level"] != "INFO" || rec["status"] != "RATE_LIMITED" || rec["msgs"] != "" {
		t.Errorf("level/status/msgs = %v/%v/%q, want INFO/RATE_LIMITED/empty", rec["level"], rec["status"], rec["msgs"])
	}
}

// TestReactLogLine: a log read leaves one react.pull line: the user as user_hash (never the id), the chat,
// the cursor it read from, how many rows came back and whether more wait, the response bytes, the status
// and the time. A refused read is an info line with its status.
func TestReactLogLine(t *testing.T) {
	e := newEnv(t)
	core, _ := e.startCore(t, "core-1")
	srv := e.startReacts(t)
	_, since := reactLog(t, e, core.URL)

	var buf *lockedBuf
	var rec map[string]any
	// Rows show up once no older transaction of the server is open; retry the read until all 3 are there.
	for deadline := time.Now().Add(3 * time.Second); ; {
		buf = captureLogs(t)
		if code, _ := getLog(t, srv.URL, fmt.Sprintf("?conv=1&since=%d", since), "alice"); code != http.StatusOK {
			t.Fatalf("log = %d", code)
		}
		rec = logLine(t, buf, "react.pull")
		if rec["rows"] == float64(3) || time.Now().After(deadline) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if rec["level"] != "DEBUG" || rec["status"] != "OK" || rec["user_hash"] != observability.UserHash("alice") {
		t.Errorf("level/status/user_hash = %v/%v/%v", rec["level"], rec["status"], rec["user_hash"])
	}
	if rec["conv"] != float64(1) || rec["since"] != float64(since) || rec["rows"] != float64(3) || rec["more"] != false {
		t.Errorf("conv/since/rows/more = %v/%v/%v/%v, want 1/%d/3/false", rec["conv"], rec["since"], rec["rows"], rec["more"], since)
	}
	if b, _ := rec["bytes"].(float64); b < 10 {
		t.Errorf("bytes = %v, want the response size", rec["bytes"])
	}
	if !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(fmt.Sprint(rec["trace_id"])) {
		t.Errorf("trace_id = %v, want 32 hex", rec["trace_id"])
	}
	if _, ok := rec["ms"].(float64); !ok {
		t.Errorf("ms = %v, want a number", rec["ms"])
	}
	if line, _ := json.Marshal(rec); strings.Contains(string(line), "alice") {
		t.Errorf("the line names the user: %s", line)
	}

	// A refused read is an info line with its status.
	buf2 := captureLogs(t)
	getLog(t, srv.URL, "?conv=oops", "alice")
	if rec := logLine(t, buf2, "react.pull"); rec["level"] != "INFO" || rec["status"] != proto.CodeBadRequest || rec["rows"] != float64(0) {
		t.Errorf("bad read line = %v, want INFO bad_request with 0 rows", rec)
	}
}

// TestReactAppliedLineSaysWhatEachOpDid (react observability): next to the keys that were there, the line
// carries `effect` (client_react_id:what it did, one of applied / noop / replayed / rejected: the outcome,
// not the animation) and `rejected_codes` (code:count). A resend of the same ops writes nothing: every op
// is replayed and no message is signalled.
func TestReactAppliedLineSaysWhatEachOpDid(t *testing.T) {
	e := newEnv(t)
	core, _ := e.startCore(t, "core-1")
	var ack proto.AckBatchMsg
	post(t, core.URL, "/send_batch", "alice", "phone", proto.SendBatchMsg{ConvID: 1, Items: textItems("rl-6")}, &ack)
	sid := ack.Items[0].ServerID
	ops := []proto.ReactOp{
		{ClientReactID: "rl-e1", Msg: sid, Op: "add", Emoji: "like"},
		{ClientReactID: "rl-e2", Msg: sid, Op: "clear", Emoji: "wow"}, // nothing of wow to clear
		{ClientReactID: "rl-e3", Msg: sid, Op: "add", Emoji: "no_such_react"},
		{ClientReactID: "rl-e4", Msg: sid, Op: "add", Emoji: "no_such_react"}}

	first := captureLogs(t)
	post(t, core.URL, "/react_batch", "bob", "pc", proto.ReactBatchMsg{Conv: 1, Ops: ops}, nil)
	rec := logLine(t, first, "react.applied")
	if want := "rl-e1:applied,rl-e2:noop,rl-e3:rejected,rl-e4:rejected"; rec["effect"] != want {
		t.Errorf("effect = %v, want %q", rec["effect"], want)
	}
	if rec["rejected_codes"] != "unknown_react:2" || rec["rejected"] != float64(2) {
		t.Errorf("rejected_codes/rejected = %v/%v, want unknown_react:2/2", rec["rejected_codes"], rec["rejected"])
	}
	// The keys that were there keep their meaning.
	if msgs, _ := rec["msgs"].(string); !strings.HasPrefix(msgs, fmt.Sprintf("%d:", sid)) || strings.Contains(msgs, ",") || rec["replayed"] != "" {
		t.Errorf("msgs/replayed = %v/%q, want one %d:seq/empty", rec["msgs"], rec["replayed"], sid)
	}

	second := captureLogs(t)
	post(t, core.URL, "/react_batch", "bob", "pc", proto.ReactBatchMsg{Conv: 1, Ops: ops[:2]}, nil)
	rec = logLine(t, second, "react.applied")
	if rec["msgs"] != "" {
		t.Errorf("resend msgs = %v, want empty (nothing changed, no signal)", rec["msgs"])
	}
	if rec["effect"] != "rl-e1:replayed,rl-e2:replayed" || rec["rejected_codes"] != "" {
		t.Errorf("resend effect/rejected_codes = %v/%q, want both replayed and no codes", rec["effect"], rec["rejected_codes"])
	}
}
