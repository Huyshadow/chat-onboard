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
// status, each message's new rev (msg:rev) and the commit time the ACK carries. An OK batch is debug;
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
	if rack.Status != proto.ReactStatusOK || len(rack.Msgs) != 1 {
		t.Fatalf("ACK = %+v", rack)
	}

	rec := logLine(t, buf, "react.applied")
	if rec["trace_id"] != trace.ID(tp) || !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(rec["trace_id"].(string)) {
		t.Errorf("trace_id = %v, want the CS's %s", rec["trace_id"], trace.ID(tp))
	}
	if rec["level"] != "DEBUG" || rec["status"] != "OK" || rec["conv"] != float64(1) || rec["batch_n"] != float64(2) {
		t.Errorf("level/status/conv/batch_n = %v/%v/%v/%v, want DEBUG/OK/1/2", rec["level"], rec["status"], rec["conv"], rec["batch_n"])
	}
	if want := fmt.Sprintf("%d:%d", sid, rack.Msgs[0].Rev); rec["msgs"] != want {
		t.Errorf("msgs = %v, want %q", rec["msgs"], want)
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

// TestReactPullLine: a pull leaves one react.pull line: the user as user_hash (never the id), how many
// messages the client asked about and how many came back, the response bytes, the status and the time.
func TestReactPullLine(t *testing.T) {
	e := newEnv(t)
	core, _ := e.startCore(t, "core-1")
	srv := e.startReacts(t)
	var ack proto.AckBatchMsg
	post(t, core.URL, "/send_batch", "alice", "phone", proto.SendBatchMsg{ConvID: 1, Items: textItems("rl-3")}, &ack)
	sid := ack.Items[0].ServerID
	post(t, core.URL, "/react_batch", "bob", "pc", proto.ReactBatchMsg{Conv: 1,
		Ops: []proto.ReactOp{{ClientReactID: "rl-r4", Msg: sid, Op: "add", Emoji: "like"}}}, nil)

	buf := captureLogs(t)
	var res proto.ReactPullResponse
	if code := post(t, srv.URL, "/reacts/pull", "alice", "pc",
		proto.ReactPullRequest{Chats: []proto.PullChat{{Conv: 1, Msgs: []proto.PullKnown{{Msg: sid}}}}}, &res); code != http.StatusOK {
		t.Fatalf("pull = %d", code)
	}
	rec := logLine(t, buf, "react.pull")
	if rec["level"] != "DEBUG" || rec["status"] != "OK" || rec["user_hash"] != observability.UserHash("alice") {
		t.Errorf("level/status/user_hash = %v/%v/%v", rec["level"], rec["status"], rec["user_hash"])
	}
	if rec["msgs_asked"] != float64(1) || rec["msgs_answered"] != float64(1) {
		t.Errorf("msgs_asked/msgs_answered = %v/%v, want 1/1", rec["msgs_asked"], rec["msgs_answered"])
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

	// A refused pull is an info line with its status.
	buf2 := captureLogs(t)
	post(t, srv.URL, "/reacts/pull", "alice", "pc", proto.ReactPullRequest{}, nil)
	if rec := logLine(t, buf2, "react.pull"); rec["level"] != "INFO" || rec["status"] != proto.CodeBadRequest || rec["msgs_answered"] != float64(0) {
		t.Errorf("bad pull line = %v, want INFO bad_request with 0 answered", rec)
	}
}
