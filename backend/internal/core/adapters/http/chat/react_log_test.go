package chat_test

import (
	"context"
	"encoding/json"
	"expvar"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// minLogSeq is the seq of the oldest react_ops row of conv 1: a client's since is "the seq before it".
// (The seq is a global sequence, so a test cannot assume it starts at 1.)
func minLogSeq(t *testing.T) int64 {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	var id int64
	if err := conn.QueryRow(ctx, `SELECT min(id) FROM react_ops WHERE conv_id = 1 AND status = 'ok'`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// getLog calls GET /reacts/log as user and returns the status code and the raw body (also on a non-2xx).
func getLog(t *testing.T, base, query, user string) (int, []byte) {
	t.Helper()
	return getLogAs(t, base, query, user, "pc")
}

func getLogAs(t *testing.T, base, query, user, device string) (int, []byte) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, base+"/reacts/log"+query, nil)
	req.Header.Set(proto.HeaderUser, user)
	req.Header.Set(proto.HeaderDevice, device)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, body
}

// reactLog sends alice's message, has bob react on it (one tap of like, one of heart, then clear his like)
// and returns the message's server_id and the seq to read from.
func reactLog(t *testing.T, e *env, coreURL string) (sid, since int64) {
	t.Helper()
	var ack proto.AckBatchMsg
	post(t, coreURL, "/send_batch", "alice", "phone", proto.SendBatchMsg{ConvID: 1, Items: textItems("lg-1")}, &ack)
	if len(ack.Items) != 1 || ack.Items[0].Status != proto.AckOK {
		t.Fatalf("send = %+v", ack)
	}
	sid = ack.Items[0].ServerID
	var rack proto.ReactAckBatchMsg
	if code := post(t, coreURL, "/react_batch", "bob", "pc", proto.ReactBatchMsg{Conv: 1, Ops: []proto.ReactOp{
		{ClientReactID: "lg-r1", Msg: sid, Op: "add", Emoji: "like"},
		{ClientReactID: "lg-r2", Msg: sid, Op: "add", Emoji: "heart"},
		{ClientReactID: "lg-r3", Msg: sid, Op: "clear", Emoji: "like"}}}, &rack); code != http.StatusOK || rack.Status != proto.ReactStatusOK {
		t.Fatalf("react = %d %+v", code, rack)
	}
	return sid, minLogSeq(t) - 1
}

// logReply is GET /reacts/log's body as a client reads it, with the row keys spelled out so a renamed
// field fails here.
type logReply struct {
	Status      string `json:"status"`
	Rows        []map[string]any
	LastSeq     int64 `json:"last_seq"`
	LogStartSeq int64 `json:"log_start_seq"`
	More        bool  `json:"more"`
}

// TestHandlerLogShape: GET /reacts/log answers 200 with {status, rows:[{seq, msg, user, key, op, amount,
// at}], last_seq, log_start_seq, more}; POST /reacts/pull is gone (404) and a non-member sees FORBIDDEN.
func TestHandlerLogShape(t *testing.T) {
	e := newEnv(t)
	core, _ := e.startCore(t, "core-1")
	srv := e.startReacts(t)
	sid, since := reactLog(t, e, core.URL)

	var code int
	var body []byte
	var reply logReply
	// The log shows a row once no older transaction is open; the database server may hold one for a moment.
	for deadline := time.Now().Add(3 * time.Second); ; {
		code, body = getLog(t, srv.URL, fmt.Sprintf("?conv=1&since=%d", since), "alice")
		reply = logReply{}
		if err := json.Unmarshal(body, &reply); err != nil {
			t.Fatalf("body %s: %v", body, err)
		}
		if code != http.StatusOK || len(reply.Rows) >= 3 || time.Now().After(deadline) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if code != http.StatusOK || reply.Status != "OK" || len(reply.Rows) != 3 || reply.More {
		t.Fatalf("log = %d %s, want 200 OK with 3 rows", code, body)
	}
	var raw struct {
		Rows []map[string]json.RawMessage `json:"rows"`
	}
	_ = json.Unmarshal(body, &raw)
	for _, key := range []string{"seq", "msg", "user", "key", "op", "amount", "at"} {
		if _, ok := raw.Rows[0][key]; !ok {
			t.Errorf("a row has no %q: %s", key, body)
		}
	}
	if len(raw.Rows[0]) != 7 {
		t.Errorf("a row has %d fields, want 7: %s", len(raw.Rows[0]), body)
	}
	first, last := reply.Rows[0], reply.Rows[2]
	if first["user"] != "bob" || first["key"] != "like" || first["op"] != "add" || first["amount"] != float64(1) || first["msg"] != float64(sid) {
		t.Errorf("first row = %v, want bob's add of like on %d", first, sid)
	}
	if last["op"] != "clear" || last["key"] != "like" || last["amount"] != float64(1) {
		t.Errorf("last row = %v, want the clear of like that took 1 tap", last)
	}
	if reply.LastSeq != int64(last["seq"].(float64)) || reply.LogStartSeq != since+1 {
		t.Errorf("last_seq %d, log_start_seq %d; want %v and %d", reply.LastSeq, reply.LogStartSeq, last["seq"], since+1)
	}

	// The sender can reconcile its own adds and clears before the TCP ACK. Other devices see the same counts.
	query := fmt.Sprintf("?conv=1&since=%d", since)
	for _, tt := range []struct {
		device             string
		wantAdd, wantClear any
	}{{"pc", "lg-r1", "lg-r3"}, {"laptop", nil, nil}} {
		status, body := getLogAs(t, srv.URL, query, "bob", tt.device)
		var got logReply
		if err := json.Unmarshal(body, &got); err != nil || status != http.StatusOK || len(got.Rows) != 3 {
			t.Fatalf("log for bob/%s = %d %s, error %v", tt.device, status, body, err)
		}
		if got.Rows[0]["client_react_id"] != tt.wantAdd || got.Rows[2]["client_react_id"] != tt.wantClear {
			t.Errorf("log for bob/%s = %s, want first ADD ID %v and CLEAR ID %v", tt.device, body, tt.wantAdd, tt.wantClear)
		}
	}

	// An empty answer still has the empty array, not null.
	_, body = getLog(t, srv.URL, fmt.Sprintf("?conv=1&since=%d", reply.LastSeq), "alice")
	if got := string(body); !json.Valid(body) || !(strings.Contains(got, `"rows":[]`) && strings.Contains(got, `"more":false`)) {
		t.Errorf("up to date body = %s, want rows [] and more false", body)
	}

	if code, _ := getLog(t, srv.URL, "?conv=1&since=0", "carol"); code != http.StatusOK {
		t.Fatalf("non-member status = %d, want 200 with a FORBIDDEN body", code)
	}
	_, body = getLog(t, srv.URL, "?conv=1&since=0", "carol")
	var denied logReply
	_ = json.Unmarshal(body, &denied)
	if denied.Status != "FORBIDDEN" || len(denied.Rows) != 0 {
		t.Errorf("non-member body = %s, want FORBIDDEN and no rows", body)
	}

	// The pull is gone. cmd/chat/core.go mounts the react routes beside "/" (the chat router, which answers
	// 404 to a path it does not know); the same shape here. On the react routes alone Go's mux would say 405,
	// because GET /reacts/{key} matches the path.
	mux := http.NewServeMux()
	corewire.MountReacts(mux, corewire.ReactsConfig{Store: e.st, Dir: t.TempDir()})
	mux.Handle("/", http.NotFoundHandler())
	core404 := httptest.NewServer(mux)
	t.Cleanup(core404.Close)
	if got := post(t, core404.URL, "/reacts/pull", "alice", "pc", map[string]any{}, nil); got != http.StatusNotFound {
		t.Errorf("POST /reacts/pull = %d, want 404 (the pull is replaced by the log)", got)
	}
	if got := post(t, srv.URL, "/reacts/log", "alice", "pc", map[string]any{}, nil); got != http.StatusMethodNotAllowed {
		t.Errorf("POST /reacts/log = %d, want 405 (the log is read with GET)", got)
	}
}

// TestHandlerLogResync: a since older than what the log keeps is 200 RESYNC_REQUIRED with the log's
// start and end and no rows.
func TestHandlerLogResync(t *testing.T) {
	e := newEnv(t)
	core, _ := e.startCore(t, "core-1")
	srv := e.startReacts(t)
	_, since := reactLog(t, e, core.URL)
	// Drop the oldest row with the real retention job (it also moves the chat's prune watermark): the row is
	// the log's first, so a client at `since` is fine until it goes, and one before it has lost a row after.
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, `UPDATE react_ops SET created_at = now() - interval '8 days' WHERE id = $1`, since+1); err != nil {
		t.Fatal(err)
	}
	if p, err := postgres.NewFrames(e.st).PruneReactLog(ctx, time.Now().Add(-reaction.LogRetention), 5000); err != nil || p.Rows != 1 {
		t.Fatalf("prune = %+v, %v, want 1 row", p, err)
	}
	var reply logReply
	var code int
	var body []byte
	for deadline := time.Now().Add(3 * time.Second); ; {
		code, body = getLog(t, srv.URL, fmt.Sprintf("?conv=1&since=%d", since-5), "alice")
		reply = logReply{}
		_ = json.Unmarshal(body, &reply)
		if (reply.Status == "RESYNC_REQUIRED" && reply.LastSeq >= reply.LogStartSeq) || time.Now().After(deadline) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if code != http.StatusOK || reply.Status != "RESYNC_REQUIRED" || len(reply.Rows) != 0 || reply.LogStartSeq <= since+1 || reply.LastSeq < reply.LogStartSeq {
		t.Fatalf("log = %d %s, want RESYNC_REQUIRED with log_start_seq after %d and last_seq at or past it", code, body, since+1)
	}
	// The refusal is logged once (info) with the cursor, the log's start and its end.
	buf := captureLogs(t)
	getLog(t, srv.URL, fmt.Sprintf("?conv=1&since=%d", since-5), "alice")
	rec := logLine(t, buf, "react.resync_required")
	if rec["level"] != "INFO" || rec["conv"] != float64(1) || rec["since"] != float64(since-5) ||
		rec["log_start_seq"] != float64(reply.LogStartSeq) || rec["last_seq"] != float64(reply.LastSeq) {
		t.Errorf("react.resync_required = %v, want INFO conv 1 since %d log_start_seq %d last_seq %d", rec, since-5, reply.LogStartSeq, reply.LastSeq)
	}
}

// TestHandlerLogLimits: malformed or out-of-range parameters are a 400 and nothing is read; a limit over
// the maximum is capped, not refused.
func TestHandlerLogLimits(t *testing.T) {
	e := newEnv(t)
	srv := e.startReacts(t)
	for query, want := range map[string]int{
		"?conv=1&since=0":            http.StatusOK,
		"?conv=1":                    http.StatusOK, // since defaults to 0
		"?conv=1&since=0&limit=1":    http.StatusOK,
		"?conv=1&since=0&limit=500":  http.StatusOK,
		"?conv=1&since=0&limit=501":  http.StatusOK, // capped at 500
		"":                           http.StatusBadRequest,
		"?conv=0&since=0":            http.StatusBadRequest,
		"?conv=x&since=0":            http.StatusBadRequest,
		"?conv=1&since=-1":           http.StatusBadRequest,
		"?conv=1&since=x":            http.StatusBadRequest,
		"?conv=1&since=0&limit=0":    http.StatusBadRequest,
		"?conv=1&since=0&limit=-3":   http.StatusBadRequest,
		"?conv=1&since=0&limit=lots": http.StatusBadRequest,
	} {
		if got, body := getLog(t, srv.URL, query, "alice"); got != want {
			t.Errorf("GET /reacts/log%s = %d %s, want %d", query, got, body, want)
		}
	}
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/reacts/log?conv=1", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("no identity: status = %d, want 400", resp.StatusCode)
	}
}

// TestLogWireNamesMatchDomain: the strings the wire and the use case share are spelled the same.
func TestLogWireNamesMatchDomain(t *testing.T) {
	if proto.ReactLogResync != reaction.LogStatusResync || proto.ReactLogForbidden != reaction.LogStatusForbidden || proto.ReactLogOK != "OK" {
		t.Errorf("wire statuses %q %q %q vs domain %q %q", proto.ReactLogOK, proto.ReactLogResync, proto.ReactLogForbidden,
			reaction.LogStatusResync, reaction.LogStatusForbidden)
	}
	if proto.ReactLogMaxLimit != reaction.LogMaxLimit {
		t.Errorf("wire max limit %d != domain %d", proto.ReactLogMaxLimit, reaction.LogMaxLimit)
	}
}

// pullCount reads one key of the react_pulls expvar map (0 when absent).
func pullCount(key string) int64 {
	if v, ok := metrics.ReactPulls.Get(key).(*expvar.Int); ok {
		return v.Value()
	}
	return 0
}

// TestReactAckServerTsAndLogCounters (react observability): the core stamps server_ts on an OK
// REACT_ACK_BATCH (its clock after the commit, Unix ms) and counts each log read by status with the bytes
// it sent and its latency. A malformed read counts as bad_request, a good one as OK.
func TestReactAckServerTsAndLogCounters(t *testing.T) {
	e := newEnv(t)
	core, _ := e.startCore(t, "core-1")
	srv := e.startReacts(t)
	var ack proto.AckBatchMsg
	post(t, core.URL, "/send_batch", "alice", "phone", proto.SendBatchMsg{ConvID: 1, Items: textItems("ts-1")}, &ack)
	if len(ack.Items) != 1 || ack.Items[0].Status != proto.AckOK {
		t.Fatalf("send = %+v", ack)
	}
	sid := ack.Items[0].ServerID

	before := time.Now().UnixMilli()
	var rack proto.ReactAckBatchMsg
	post(t, core.URL, "/react_batch", "bob", "pc", proto.ReactBatchMsg{Conv: 1, Ops: []proto.ReactOp{{ClientReactID: "ts-r1", Msg: sid, Op: "add", Emoji: "like"}}}, &rack)
	after := time.Now().UnixMilli()
	if rack.Status != proto.ReactStatusOK || rack.ServerTs < before || rack.ServerTs > after {
		t.Fatalf("ACK = %+v, want OK with server_ts in [%d, %d]", rack, before, after)
	}

	ok, bad, bytes, lat := pullCount("OK"), pullCount("bad_request"), metrics.ReactPullBytes.Value(), metrics.ReactPullLatency.Snapshot().Count
	if code, _ := getLog(t, srv.URL, fmt.Sprintf("?conv=1&since=%d", minLogSeq(t)-1), "alice"); code != http.StatusOK {
		t.Fatalf("log = %d", code)
	}
	if code, _ := getLog(t, srv.URL, "?conv=nope", "alice"); code != http.StatusBadRequest {
		t.Fatalf("malformed log read = %d", code)
	}
	if got := pullCount("OK") - ok; got != 1 {
		t.Errorf(`react_pulls["OK"] grew by %d, want 1`, got)
	}
	if got := pullCount("bad_request") - bad; got != 1 {
		t.Errorf(`react_pulls["bad_request"] grew by %d, want 1`, got)
	}
	if metrics.ReactPullBytes.Value() <= bytes {
		t.Errorf("react_pull_bytes did not grow")
	}
	if got := metrics.ReactPullLatency.Snapshot().Count - lat; got != 2 {
		t.Errorf("react_pull_ms observed %d reads, want 2", got)
	}
}
