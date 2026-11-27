package chat_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/proto"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// startDifference serves GET /difference and /history over e's stores, as the core's public mux does.
func (e *env) startDifference(t *testing.T, tweak func(*corewire.DifferenceConfig)) *httptest.Server {
	t.Helper()
	cfg := corewire.DifferenceConfig{Store: e.st, Redis: e.rdb}
	if tweak != nil {
		tweak(&cfg)
	}
	srv := httptest.NewServer(corewire.NewDifference(cfg))
	t.Cleanup(srv.Close)
	return srv
}

// get calls a public endpoint as user (identity headers; no secret is configured) with extra
// headers, decodes a 2xx answer into out, and returns the status and the response headers.
func get(t *testing.T, base, path, user string, hdr map[string]string, out any) (int, http.Header) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, base+path, nil)
	if user != "" {
		req.Header.Set(proto.HeaderUser, user)
		req.Header.Set(proto.HeaderDevice, "pc")
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if out != nil && resp.StatusCode < 300 {
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			t.Fatal(err)
		}
	}
	return resp.StatusCode, resp.Header
}

// sendConv1 appends n messages from alice to conv 1 (alice and bob), server_id 1..n: bob's pts
// become 1..n.
func sendConv1(t *testing.T, e *env, n int) {
	t.Helper()
	msgs := postgres.NewMessages(e.st)
	for i := int64(1); i <= int64(n); i++ {
		if _, _, err := msgs.Append(context.Background(), chat.NewMessage{ConvID: 1, ServerID: i, Epoch: 1,
			Partition: conversation.PartitionOf(1), SenderUser: "alice", SenderDevice: "phone",
			ClientMsgID: fmt.Sprint("d-", i), Body: fmt.Sprint("m", i)}); err != nil {
			t.Fatal(err)
		}
	}
}

// sqlConn is a direct connection to the test database, for setup the stores don't offer.
func sqlConn(t *testing.T) *pgx.Conn {
	t.Helper()
	conn, err := pgx.Connect(context.Background(), testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close(context.Background()) })
	return conn
}

// resetCursors zeroes conv 1's stored receipt cursors: conv_members survives the per-test reset,
// and SaveCursors only ever raises them.
func resetCursors(t *testing.T) {
	t.Helper()
	if _, err := sqlConn(t).Exec(context.Background(), `UPDATE conv_members SET delivered_seq = 0, read_seq = 0 WHERE conv_id = 1`); err != nil {
		t.Fatal(err)
	}
}

var cont = map[string]string{proto.HeaderDifferenceContinue: "1"}

// TestDifferencePages (F5, with a test-sized cap): 250 updates after pts 1 come in pages of
// 100, 100 and 50, More true, true, false, each page's Pts its last update's pts; every update
// carries its message, and a page carries alice's receipt in the conversation it touches.
func TestDifferencePages(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	sendConv1(t, e, 251)
	resetCursors(t)
	if err := e.st.SaveCursors(ctx, []chat.ReceiptState{{ConvID: 1, User: "alice", DeliveredSeq: 251, ReadSeq: 200}}); err != nil {
		t.Fatal(err)
	}
	srv := e.startDifference(t, func(c *corewire.DifferenceConfig) { c.PageUpdates = 100 })

	pts, sizes, mores := int64(1), []int{}, []bool{}
	for i := 0; i < 5; i++ {
		var page proto.DifferenceResult
		var hdr map[string]string
		if i > 0 {
			hdr = cont
		}
		if code, _ := get(t, srv.URL, fmt.Sprint("/difference?pts=", pts), "bob", hdr, &page); code != http.StatusOK {
			t.Fatalf("page %d: status %d", i, code)
		}
		if page.TooFar != nil || len(page.Updates) == 0 {
			t.Fatalf("page %d = %+v, want updates", i, page)
		}
		for j, u := range page.Updates {
			want := pts + int64(j) + 1
			if u.Pts != want || u.Kind != proto.UpdateMessage || u.ConvID != 1 || u.Message == nil || u.Message.ServerID != want ||
				u.Message.Body != fmt.Sprint("m", want) {
				t.Fatalf("page %d update %d = %+v, want pts %d with message %d", i, j, u, want, want)
			}
		}
		last := page.Updates[len(page.Updates)-1].Pts
		if page.Pts != last {
			t.Fatalf("page %d: pts %d, want the last update's %d", i, page.Pts, last)
		}
		if len(page.Receipts) != 1 || page.Receipts[0] != (proto.ReceiptMsg{ConvID: 1, User: "alice", DeliveredSeq: 251, ReadSeq: 200}) {
			t.Fatalf("page %d receipts = %+v, want alice's cursors in conv 1", i, page.Receipts)
		}
		sizes, mores, pts = append(sizes, len(page.Updates)), append(mores, page.More), page.Pts
		if !page.More {
			break
		}
	}
	if fmt.Sprint(sizes, mores) != "[100 100 50] [true true false]" || pts != 251 {
		t.Fatalf("pages %v more %v ending at pts %d, want [100 100 50] [true true false] at 251", sizes, mores, pts)
	}
	var done proto.DifferenceResult
	if code, _ := get(t, srv.URL, "/difference?pts=251", "bob", nil, &done); code != http.StatusOK ||
		len(done.Updates) != 0 || done.More || done.Pts != 251 || done.TooFar != nil {
		t.Fatalf("up to date = %d %+v, want no updates at pts 251", code, done)
	}
}

// TestDifferenceTooFar (F6, D2): after a prune that keeps only pts >= 40, pts 10 gets the
// snapshot: the current pts and every conversation of bob's with its last server_id and his read
// cursor. pts 39 still reads the log, and pts 0 (a new device) always gets the snapshot.
func TestDifferenceTooFar(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	sendConv1(t, e, 50)
	resetCursors(t)
	if err := e.st.SaveCursors(ctx, []chat.ReceiptState{{ConvID: 1, User: "bob", DeliveredSeq: 9, ReadSeq: 7}}); err != nil {
		t.Fatal(err)
	}
	conn := sqlConn(t)
	if _, err := conn.Exec(ctx, `UPDATE user_updates SET created_at = now() - interval '8 days' WHERE user_id = 'bob' AND pts < 40`); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.PruneUpdates(ctx, time.Now().Add(-7*24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	srv := e.startDifference(t, nil)

	for _, pts := range []int64{10, 0} {
		var page proto.DifferenceResult
		if code, _ := get(t, srv.URL, fmt.Sprint("/difference?pts=", pts), "bob", nil, &page); code != http.StatusOK {
			t.Fatalf("pts %d: status %d", pts, code)
		}
		if page.TooFar == nil || page.TooFar.Pts != 50 || page.Pts != 50 || len(page.Updates) != 0 {
			t.Fatalf("pts %d = %+v, want the too-far snapshot at pts 50", pts, page)
		}
		heads := map[int64]proto.ConvHead{}
		for _, h := range page.TooFar.Convs {
			heads[h.ConvID] = h
		}
		// Other tests leave bob in more conversations (conv_members survives the reset): every one
		// he is active in must be listed, and conv 1 and 2 with their exact heads.
		var active int
		if err := conn.QueryRow(ctx, `SELECT count(*) FROM conv_members WHERE user_id = 'bob' AND left_at IS NULL`).Scan(&active); err != nil {
			t.Fatal(err)
		}
		var lastTS int64
		if err := conn.QueryRow(ctx, `SELECT (extract(epoch FROM created_at) * 1000)::bigint FROM messages WHERE conv_id = 1 AND server_id = 50`).Scan(&lastTS); err != nil {
			t.Fatal(err)
		}
		if heads[1] != (proto.ConvHead{ConvID: 1, LastServerID: 50, ReadID: 7, LastTS: lastTS}) || lastTS <= 0 || heads[2] != (proto.ConvHead{ConvID: 2}) ||
			len(page.TooFar.Convs) != active || len(heads) != active {
			t.Fatalf("pts %d convs = %+v, want all %d of bob's, conv 1 at 50 read 7 and conv 2 empty", pts, page.TooFar.Convs, active)
		}
	}
	var page proto.DifferenceResult
	if code, _ := get(t, srv.URL, "/difference?pts=39", "bob", nil, &page); code != http.StatusOK ||
		page.TooFar != nil || len(page.Updates) != 11 || page.Updates[0].Pts != 40 {
		t.Fatalf("pts 39 = %d %+v, want updates 40..50", code, page)
	}
}

// TestDifferenceRateLimited: one user gets 10 calls at once (burst), then the 11th within the
// same second is 429 with Retry-After >= 1 and code rate_limited. A continuation call (the
// client's `more` follow-up) and another user are not limited, and a second later bob may call.
func TestDifferenceRateLimited(t *testing.T) {
	e := newEnv(t)
	sendConv1(t, e, 2)
	now := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	srv := e.startDifference(t, func(c *corewire.DifferenceConfig) { c.Now = func() time.Time { return now } })
	for i := 1; i <= 10; i++ {
		if code, _ := get(t, srv.URL, "/difference?pts=1", "bob", nil, nil); code != http.StatusOK {
			t.Fatalf("call %d: status %d, want 200 (burst 10)", i, code)
		}
	}
	code, hdr := get(t, srv.URL, "/difference?pts=1", "bob", nil, nil)
	ra, _ := strconv.Atoi(hdr.Get("Retry-After"))
	if code != http.StatusTooManyRequests || ra < 1 {
		t.Fatalf("11th call: status %d, Retry-After %q; want 429 and >= 1", code, hdr.Get("Retry-After"))
	}
	if code, _ := get(t, srv.URL, "/difference?pts=1", "bob", cont, nil); code != http.StatusOK {
		t.Fatalf("continuation while limited: status %d, want 200 (exempt)", code)
	}
	if code, _ := get(t, srv.URL, "/difference?pts=1", "alice", nil, nil); code != http.StatusOK {
		t.Fatalf("alice while bob is limited: status %d, want 200 (per user)", code)
	}
	now = now.Add(time.Second)
	if code, _ := get(t, srv.URL, "/difference?pts=1", "bob", nil, nil); code != http.StatusOK {
		t.Fatalf("a second later: status %d, want 200 (5/s refill)", code)
	}
}

// TestHistoryNewest50 (F8, G7): with 120 messages, no `before` returns 71..120 oldest first plus
// the other members' receipts; before=71 returns 21..70 without them. A non-member is refused and
// a malformed query is a bad request.
func TestHistoryNewest50(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	sendConv1(t, e, 120)
	resetCursors(t)
	if err := e.st.SaveCursors(ctx, []chat.ReceiptState{{ConvID: 1, User: "alice", DeliveredSeq: 120, ReadSeq: 100},
		{ConvID: 1, User: "bob", DeliveredSeq: 5, ReadSeq: 5}}); err != nil {
		t.Fatal(err)
	}
	srv := e.startDifference(t, nil)

	var first, older proto.HistoryResult
	if code, _ := get(t, srv.URL, "/history?conv_id=1", "bob", nil, &first); code != http.StatusOK {
		t.Fatalf("first page: status %d", code)
	}
	if first.ConvID != 1 || len(first.Messages) != 50 || first.Messages[0].ServerID != 71 || first.Messages[49].ServerID != 120 ||
		len(first.Receipts) != 1 || first.Receipts[0] != (proto.ReceiptMsg{ConvID: 1, User: "alice", DeliveredSeq: 120, ReadSeq: 100}) {
		t.Fatalf("first page = %d messages from %v, receipts %+v; want 71..120 and alice's receipt only",
			len(first.Messages), first.Messages[0].ServerID, first.Receipts)
	}
	if code, _ := get(t, srv.URL, "/history?conv_id=1&before=71&limit=50", "bob", nil, &older); code != http.StatusOK {
		t.Fatalf("older page: status %d", code)
	}
	if len(older.Messages) != 50 || older.Messages[0].ServerID != 21 || older.Messages[49].ServerID != 70 || older.Receipts != nil {
		t.Fatalf("older page = %d messages from %v, receipts %+v; want 21..70, none", len(older.Messages), older.Messages[0].ServerID, older.Receipts)
	}
	if code, _ := get(t, srv.URL, "/history?conv_id=1", "carol", nil, nil); code != http.StatusForbidden {
		t.Fatalf("non-member: status %d, want 403", code)
	}
	for _, q := range []string{"/history", "/history?conv_id=x", "/history?conv_id=1&before=-1", "/history?conv_id=1&limit=x", "/difference?pts=x", "/difference"} {
		if code, _ := get(t, srv.URL, q, "bob", nil, nil); code != http.StatusBadRequest {
			t.Fatalf("%s: status %d, want 400", q, code)
		}
	}
}

// TestDifferenceNeedsAuth (G3): with an auth secret the caller is the verified Bearer token: no
// token is 401 (code forbidden) and identity headers alone are ignored.
func TestDifferenceNeedsAuth(t *testing.T) {
	e := newEnv(t)
	sendConv1(t, e, 2)
	secret := []byte("difference-test-secret-0123456789")
	srv := e.startDifference(t, func(c *corewire.DifferenceConfig) { c.AuthSecret = secret })
	for _, path := range []string{"/difference?pts=1", "/history?conv_id=1"} {
		if code, _ := get(t, srv.URL, path, "bob", nil, nil); code != http.StatusUnauthorized {
			t.Fatalf("%s without a token: status %d, want 401", path, code)
		}
	}
	now := time.Now()
	tok := auth.Mint(secret, auth.Claims{Sub: "bob", Dev: "pc", Iss: auth.Issuer, Aud: auth.Audience,
		Iat: now.Unix(), Exp: now.Add(time.Minute).Unix()})
	var page proto.DifferenceResult
	if code, _ := get(t, srv.URL, "/difference?pts=1", "", map[string]string{"Authorization": "Bearer " + tok}, &page); code != http.StatusOK ||
		len(page.Updates) != 1 {
		t.Fatalf("with bob's token: status %d, %d updates; want 200 and update 2", code, len(page.Updates))
	}
}

// TestDifferenceReceiptsInBudget (review ruling): receipts count toward the page's byte budget.
// Conv 2's 100 receipts don't fit a 4 KB page after two conv-1 updates, so the page stops before
// conv 2's update with more=true and its encoded answer stays within 4 KB; the continuation
// starts at that update, which goes alone (the first-item exception) with all its receipts.
func TestDifferenceReceiptsInBudget(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	resetCursors(t)
	sendConv1(t, e, 3) // bob pts 1..3
	if _, _, err := postgres.NewMessages(e.st).Append(ctx, chat.NewMessage{ConvID: 2, ServerID: 1, Epoch: 1,
		Partition: conversation.PartitionOf(2), SenderUser: "alice", SenderDevice: "phone", ClientMsgID: "d2-1", Body: "g"}); err != nil {
		t.Fatal(err) // bob pts 4
	}
	pipe := e.rdb.Pipeline()
	for n := range 100 {
		pipe.HSet(ctx, "rcpt:{2}", fmt.Sprintf("r:member-%03d", n), 1)
	}
	if _, err := pipe.Exec(ctx); err != nil {
		t.Fatal(err)
	}
	const budget = 4096
	srv := e.startDifference(t, func(c *corewire.DifferenceConfig) { c.PageBytes = budget })

	raw := func(pts int64, hdr map[string]string) (proto.DifferenceResult, int) {
		var page proto.DifferenceResult
		if code, _ := get(t, srv.URL, fmt.Sprint("/difference?pts=", pts), "bob", hdr, &page); code != http.StatusOK {
			t.Fatalf("pts %d: status %d", pts, code)
		}
		enc, _ := json.Marshal(page)
		return page, len(enc)
	}
	page, size := raw(1, nil)
	if len(page.Updates) != 2 || !page.More || page.Pts != 3 || size > budget {
		t.Fatalf("first page = %d updates, more %v, pts %d, %d bytes; want pts 2..3, more, <= %d bytes",
			len(page.Updates), page.More, page.Pts, size, budget)
	}
	for _, r := range page.Receipts {
		if r.ConvID == 2 {
			t.Fatalf("first page carries conv 2's receipts %+v without its update", page.Receipts)
		}
	}
	page, size = raw(3, cont)
	if len(page.Updates) != 1 || page.Updates[0].ConvID != 2 || page.More || len(page.Receipts) != 100 || size <= budget {
		t.Fatalf("continuation = %d updates, more %v, %d receipts, %d bytes; want conv 2's update alone with 100 receipts (over budget, first-item exception)",
			len(page.Updates), page.More, len(page.Receipts), size)
	}
}

// TestUpdateSizeMatchesEncoding: UpdateSize and ReceiptSize are each item's encoded size plus its
// comma, and an answer is never bigger than the envelope allowance plus its items' sizes, so the
// byte budget the service keeps is a bound on the real answer.
func TestUpdateSizeMatchesEncoding(t *testing.T) {
	title := "Lunch <&>"
	ups := []chat.Update{
		{Pts: 7, PtsCount: 1, Kind: proto.UpdateMessage, ConvID: 1, ServerID: 5, Message: &chat.Message{ConvID: 1, ServerID: 5,
			Body: "<b>hi</b>", Reactions: []chat.Reaction{{User: "bob", ReactKey: "like", Count: 2}}, ReactionRevision: 3}},
		{Pts: 9223372036854775807, PtsCount: 1, Kind: proto.UpdateMemberAdd, ConvID: 2, ServerID: 4,
			Conv: &chat.ConvInfo{ConvID: 2, Kind: "group", Title: &title, Members: []string{"alice", "bob"}}},
	}
	rcpts := []chat.ReceiptState{{ConvID: 1, User: "alice", DeliveredSeq: 9, ReadSeq: 8}, {ConvID: 2, User: "carol"}}
	sum := appchat.DifferenceEnvelopeBytes
	for _, u := range ups {
		one, _ := json.Marshal(httpchat.UpdateToContract(u))
		if httpchat.UpdateSize(u) != len(one)+1 {
			t.Fatalf("UpdateSize = %d, encoded %d (+1 comma)", httpchat.UpdateSize(u), len(one))
		}
		sum += httpchat.UpdateSize(u)
	}
	for _, r := range rcpts {
		one, _ := json.Marshal(proto.ReceiptMsg{ConvID: r.ConvID, User: r.User, DeliveredSeq: r.DeliveredSeq, ReadSeq: r.ReadSeq})
		if httpchat.ReceiptSize(r) != len(one)+1 {
			t.Fatalf("ReceiptSize = %d, encoded %d (+1 comma)", httpchat.ReceiptSize(r), len(one))
		}
		sum += httpchat.ReceiptSize(r)
	}
	enc, _ := json.Marshal(httpchat.DifferenceToContract(chat.Difference{Updates: ups, Pts: ups[1].Pts, More: true, Receipts: rcpts}))
	if len(enc) > sum {
		t.Fatalf("encoded answer %d bytes > envelope + items %d: the budget would under-count", len(enc), sum)
	}
}

// TestLimiterSweepsAtMostOncePerMinute: once the map is big, full (idle) buckets are dropped, but
// not on every call: only after a minute since the last sweep.
func TestLimiterSweepsAtMostOncePerMinute(t *testing.T) {
	now := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	l := httpchat.NewUserLimiter(5, 10, func() time.Time { return now })
	for n := range 10000 {
		l.Take(fmt.Sprint("u", n))
	}
	now = now.Add(10 * time.Second) // every bucket is full again
	l.Take("x")
	if l.Buckets() != 10001 {
		t.Fatalf("buckets = %d 10 s in, want 10001 (no sweep within a minute)", l.Buckets())
	}
	now = now.Add(time.Minute)
	l.Take("y")
	if l.Buckets() != 1 {
		t.Fatalf("buckets = %d after a minute, want only y's (the full ones swept)", l.Buckets())
	}
}
