package chat_test

import (
	"context"
	"expvar"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/jackc/pgx/v5"
)

// seedTotals writes what REACT used to leave behind for the totals-based pull: user's count of key on
// message sid in message_reactions, and the message's reaction_revision. REACT now appends log rows
// instead, but /reacts/pull still reads the totals until the log pull replaces it, so its tests seed
// them. react_ops rows come from the real /react_batch call each test makes.
func (e *env) seedTotals(t *testing.T, sid int64, user, key string, count int, rev int64) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, e.url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, `INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count)
	                             SELECT 1, $1, $2, react_key, react_id, $4 FROM reacts WHERE react_key = $3 AND status = 'published'`,
		sid, user, key, count); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, `UPDATE messages SET reaction_revision = $2 WHERE conv_id = 1 AND server_id = $1`, sid, rev); err != nil {
		t.Fatal(err)
	}
}

// TestPullWireNamesMatchDomain: the strings the wire and the use case share are spelled the same.
func TestPullWireNamesMatchDomain(t *testing.T) {
	for _, p := range [][2]string{
		{proto.PullQueuePriority, reaction.PullQueuePriority}, {proto.PullQueueBackground, reaction.PullQueueBackground},
		{proto.PullQueueScheduled, reaction.PullQueueScheduled}, {proto.PullModeSnapshot, reaction.PullModeSnapshot},
		{proto.PullChatLogExpired, reaction.PullChatLogExpired}, {proto.PullChatForbidden, reaction.PullChatForbidden},
	} {
		if p[0] != p[1] {
			t.Errorf("wire %q != domain %q", p[0], p[1])
		}
	}
}

// TestPullLimits: a request over a limit is a 400 and nothing is read: 21 chats, a snapshot of 3
// chats, 201 messages of a chat, a snapshot max of 201; so are malformed values. The limits
// themselves are fine.
func TestPullLimits(t *testing.T) {
	e := newEnv(t)
	srv := e.startReacts(t)
	chats := func(n int) []proto.PullChat {
		out := make([]proto.PullChat, n)
		for i := range out {
			out[i] = proto.PullChat{Conv: int64(1000 + i)}
		}
		return out
	}
	msgs := func(n int) []proto.PullKnown {
		out := make([]proto.PullKnown, n)
		for i := range out {
			out[i] = proto.PullKnown{Msg: int64(i + 1)}
		}
		return out
	}
	for name, tc := range map[string]struct {
		req  proto.ReactPullRequest
		want int
	}{
		"20 chats":             {proto.ReactPullRequest{Chats: chats(20)}, http.StatusOK},
		"21 chats":             {proto.ReactPullRequest{Chats: chats(21)}, http.StatusBadRequest},
		"no chats":             {proto.ReactPullRequest{}, http.StatusBadRequest},
		"snapshot 2 chats":     {proto.ReactPullRequest{Mode: "snapshot", Chats: chats(2)}, http.StatusOK},
		"snapshot 3 chats":     {proto.ReactPullRequest{Mode: "snapshot", Chats: chats(3)}, http.StatusBadRequest},
		"snapshot max 200":     {proto.ReactPullRequest{Mode: "snapshot", Chats: []proto.PullChat{{Conv: 1, Max: 200}}}, http.StatusOK},
		"snapshot max 201":     {proto.ReactPullRequest{Mode: "snapshot", Chats: []proto.PullChat{{Conv: 1, Max: 201}}}, http.StatusBadRequest},
		"max below 0":          {proto.ReactPullRequest{Mode: "snapshot", Chats: []proto.PullChat{{Conv: 1, Max: -1}}}, http.StatusBadRequest},
		"200 msgs":             {proto.ReactPullRequest{Chats: []proto.PullChat{{Conv: 1, Msgs: msgs(200)}}}, http.StatusOK},
		"201 msgs":             {proto.ReactPullRequest{Chats: []proto.PullChat{{Conv: 1, Msgs: msgs(201)}}}, http.StatusBadRequest},
		"unknown mode":         {proto.ReactPullRequest{Mode: "full", Chats: chats(1)}, http.StatusBadRequest},
		"unknown queue":        {proto.ReactPullRequest{Queue: "urgent", Chats: chats(1)}, http.StatusBadRequest},
		"same chat twice":      {proto.ReactPullRequest{Chats: []proto.PullChat{{Conv: 1}, {Conv: 1}}}, http.StatusBadRequest},
		"conv 0":               {proto.ReactPullRequest{Chats: []proto.PullChat{{Conv: 0}}}, http.StatusBadRequest},
		"negative rev":         {proto.ReactPullRequest{Chats: []proto.PullChat{{Conv: 1, Msgs: []proto.PullKnown{{Msg: 1, Rev: -1}}}}}, http.StatusBadRequest},
		"queue background ok":  {proto.ReactPullRequest{Queue: "background", Chats: chats(1)}, http.StatusOK},
		"queue priority ok":    {proto.ReactPullRequest{Queue: "priority", Chats: chats(1)}, http.StatusOK},
		"queue scheduled okay": {proto.ReactPullRequest{Queue: "scheduled", Chats: chats(1)}, http.StatusOK},
	} {
		if got := post(t, srv.URL, "/reacts/pull", "alice", "pc", tc.req, nil); got != tc.want {
			t.Errorf("%s: status = %d, want %d", name, got, tc.want)
		}
	}
	if got := post(t, srv.URL, "/reacts/pull", "alice", "pc", "not an object", nil); got != http.StatusBadRequest {
		t.Errorf("malformed body: status = %d, want 400", got)
	}
}

// TestPullHTTPEndToEnd: alice sends a message, bob reacts through /react_batch, alice and bob pull over
// /reacts/pull: alice sees counts, rev and who, bob his mine; a stranger's chat is FORBIDDEN; synced_at is
// the server's time.
func TestPullHTTPEndToEnd(t *testing.T) {
	e := newEnv(t)
	core, _ := e.startCore(t, "core-1")
	srv := e.startReacts(t)

	var ack proto.AckBatchMsg
	post(t, core.URL, "/send_batch", "alice", "phone", proto.SendBatchMsg{ConvID: 1, Items: textItems("p-1")}, &ack)
	if len(ack.Items) != 1 || ack.Items[0].Status != proto.AckOK {
		t.Fatalf("send = %+v", ack)
	}
	sid := ack.Items[0].ServerID
	var rack proto.ReactAckBatchMsg
	if code := post(t, core.URL, "/react_batch", "bob", "pc", proto.ReactBatchMsg{Conv: 1, Ops: []proto.ReactOp{
		{ClientReactID: "r1", Msg: sid, Op: "add", Emoji: "like"}, {ClientReactID: "r2", Msg: sid, Op: "add", Emoji: "like"}}}, &rack); code != http.StatusOK ||
		rack.Status != proto.ReactStatusOK {
		t.Fatalf("react = %d %+v", code, rack)
	}
	e.seedTotals(t, sid, "bob", "like", 2, 2)

	before := time.Now()
	var res proto.ReactPullResponse
	req := proto.ReactPullRequest{Queue: proto.PullQueuePriority, Chats: []proto.PullChat{{Conv: 1, Active: true, Msgs: []proto.PullKnown{{Msg: sid}}}, {Conv: 424242}}}
	if code := post(t, srv.URL, "/reacts/pull", "alice", "pc", req, &res); code != http.StatusOK {
		t.Fatalf("pull = %d", code)
	}
	if res.Status != "OK" || res.SyncedAt.Before(before.Add(-time.Second)) || res.SyncedAt.After(time.Now().Add(time.Second)) || len(res.Chats) != 2 {
		t.Fatalf("response = %+v", res)
	}
	c := res.Chats[0]
	if len(c.Msgs) != 1 || c.Msgs[0].Msg != sid || c.Msgs[0].Rev != 2 || fmt.Sprint(c.Msgs[0].Counts) != "map[like:2]" ||
		len(c.Msgs[0].Mine) != 0 || len(c.Msgs[0].Who) != 1 || c.Msgs[0].Who[0].User != "bob" || c.Msgs[0].Who[0].Count != 2 || c.LatestOnMine == nil || c.LatestOnMine.User != "bob" {
		t.Fatalf("alice's chat = %+v", c)
	}
	if res.Chats[1].Conv != 424242 || res.Chats[1].Status != proto.PullChatForbidden {
		t.Fatalf("stranger chat = %+v", res.Chats[1])
	}

	var bob proto.ReactPullResponse
	post(t, srv.URL, "/reacts/pull", "bob", "pc", proto.ReactPullRequest{Chats: []proto.PullChat{{Conv: 1, Msgs: []proto.PullKnown{{Msg: sid, Rev: 1}}}}}, &bob)
	if m := bob.Chats[0].Msgs; len(m) != 1 || fmt.Sprint(m[0].Mine) != "[like]" || fmt.Sprint(m[0].MineCounts) != "map[like:2]" || m[0].Who != nil {
		t.Fatalf("bob's pull = %+v", bob.Chats[0])
	}
	// Nothing newer: an empty answer, still OK.
	var upToDate proto.ReactPullResponse
	post(t, srv.URL, "/reacts/pull", "bob", "pc", proto.ReactPullRequest{Chats: []proto.PullChat{{Conv: 1, Msgs: []proto.PullKnown{{Msg: sid, Rev: 2}}}}}, &upToDate)
	if len(upToDate.Chats) != 1 || len(upToDate.Chats[0].Msgs) != 0 {
		t.Fatalf("up to date pull = %+v", upToDate)
	}
}

// pullCount reads one key of the react_pulls expvar map (0 when absent).
func pullCount(key string) int64 {
	if v, ok := metrics.ReactPulls.Get(key).(*expvar.Int); ok {
		return v.Value()
	}
	return 0
}

// TestReactAckServerTsAndPullCounters (react observability): the core stamps server_ts on an OK
// REACT_ACK_BATCH (its clock after the commit, Unix ms) and counts each pull by status with the bytes it
// sent and its latency. A malformed pull counts as bad_request, a good one as OK.
func TestReactAckServerTsAndPullCounters(t *testing.T) {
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
	req := proto.ReactPullRequest{Chats: []proto.PullChat{{Conv: 1, Msgs: []proto.PullKnown{{Msg: sid}}}}}
	if code := post(t, srv.URL, "/reacts/pull", "alice", "pc", req, nil); code != http.StatusOK {
		t.Fatalf("pull = %d", code)
	}
	if code := post(t, srv.URL, "/reacts/pull", "alice", "pc", "not an object", nil); code != http.StatusBadRequest {
		t.Fatalf("malformed pull = %d", code)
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
		t.Errorf("react_pull_ms observed %d pulls, want 2", got)
	}
}
