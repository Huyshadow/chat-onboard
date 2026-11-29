package postgres

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// TestAppendDedupes covers Review Focus #1: the ACK was lost on 4G, the client resends with
// the same client_msg_id. The store must answer with the ORIGINAL message, not write seq 2.
func TestAppendDedupes(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	first, dup, err := st.Append(ctx, msg(1, 1, "c-1"))
	if err != nil || dup {
		t.Fatalf("first append: dup=%v err=%v", dup, err)
	}
	again, dup, err := st.Append(ctx, msg(2, 1, "c-1"))
	if err != nil || !dup {
		t.Fatalf("retry: dup=%v err=%v, want dup", dup, err)
	}
	if again.ServerID != 1 || again.ServerMsgID != first.ServerMsgID {
		t.Fatalf("retry returned %+v, want the original %+v", again, first)
	}
	if max, _ := st.MaxSeq(ctx, 1); max != 1 {
		t.Fatalf("max seq = %d, want 1 (no second row)", max)
	}
}

// TestAppendFencesOldEpoch covers Review Focus #2: owner A (epoch 1) froze in a GC pause,
// its lease expired, owner B took the partition with epoch 2 and wrote. A wakes up and tries
// to write. Postgres must refuse A, or two owners hand out seq numbers for one conversation.
func TestAppendFencesOldEpoch(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 2, "from-new-owner")); err != nil {
		t.Fatal(err)
	}
	_, _, err := st.Append(ctx, msg(2, 1, "from-old-owner"))
	if !errors.Is(err, conversation.ErrFenced) {
		t.Fatalf("err = %v, want ErrFenced", err)
	}
}

// TestDedupeIsPerUser (review finding #1): device names like "phone" are not unique across
// users. bob/phone reusing alice/phone's client id must create bob's own message, not
// return alice's row (which would lose bob's message AND leak a conversation he isn't in).
func TestDedupeIsPerUser(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "1")); err != nil {
		t.Fatal(err)
	}
	bob := chat.NewMessage{ConvID: 2, ServerID: 1, Epoch: 1, Partition: 2,
		SenderUser: "bob", SenderDevice: "phone", ClientMsgID: "1", Body: "hey"}
	got, dup, err := st.Append(ctx, bob)
	if err != nil || dup || got.ConvID != 2 || got.Sender != "bob" {
		t.Fatalf("bob append = %+v dup=%v err=%v, want a new conv-2 row", got, dup, err)
	}
}

// TestDedupeRejectsIDReuseAcrossConvs: the same device reusing one client id for a different
// conversation is a client bug. Answering with the other conversation's ACK would corrupt
// the client's cursor for that conversation, so refuse instead.
func TestDedupeRejectsIDReuseAcrossConvs(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "x")); err != nil {
		t.Fatal(err)
	}
	other := msg(1, 1, "x")
	other.ConvID, other.Partition = 2, 2
	if _, _, err := st.Append(ctx, other); !errors.Is(err, chat.ErrIDReused) {
		t.Fatalf("err = %v, want ErrIDReused", err)
	}
}

// TestDedupeRejectsIDReuseWithOtherContent (spec §10 F3): the same client id in the SAME
// conversation but with other content (another body, sealed bytes, a recall target) is a reused
// id too, never a retry: ACKing it as "sent" would show the user a message the server never
// stored. An identical retry still dedupes, and so does a retry of a message recalled since (its
// stored content is blank, so it cannot be compared).
func TestDedupeRejectsIDReuseWithOtherContent(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	first := msg(1, 1, "x")
	if _, _, err := st.Append(ctx, first); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*chat.NewMessage){
		"body":   func(m *chat.NewMessage) { m.Body = first.Body + "!" },
		"sealed": func(m *chat.NewMessage) { m.Body, m.Sealed = "", []byte("c") },
		"recall": func(m *chat.NewMessage) { m.Body, m.Kind, m.RefSeq = "", "recall", 1 },
	} {
		other := first
		change(&other)
		if _, _, err := st.Append(ctx, other); !errors.Is(err, chat.ErrIDReused) {
			t.Fatalf("%s differs: err = %v, want ErrIDReused", name, err)
		}
	}
	if _, dup, err := st.Append(ctx, first); err != nil || !dup {
		t.Fatalf("identical retry: dup=%v err=%v, want a duplicate", dup, err)
	}
	if _, _, err := st.Append(ctx, recall(2, 1, "r")); err != nil {
		t.Fatal(err)
	}
	if _, dup, err := st.Append(ctx, first); err != nil || !dup {
		t.Fatalf("retry of a recalled message: dup=%v err=%v, want a duplicate", dup, err)
	}
}

// TestDupSameConvDifferentBodyIsIDReused (spec §10 F3, "conv_id or body hash differs"): through
// SEND_BATCH, a client_msg_id seen again in the SAME conversation with another body is rejected
// (id_reused) on its own: the item is never answered "dup", nothing new is stored, the original
// row keeps its body, and the batch's other items still commit. The same body is a plain dup.
func TestDupSameConvDifferentBodyIsIDReused(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7108)
	addMembers(t, st, 7108, "alice", "pts-bob")
	first, err := st.AppendBatch(ctx, batchOf(7108, 1, "f3-a"))
	must(t, err)
	wantItem(t, "f3-a", first[0], chat.ItemOK, 1)
	other := batchOf(7108, 2, "f3-a", "f3-b")
	other[0].Body = "another body"
	items, err := st.AppendBatch(ctx, other)
	must(t, err)
	wantItem(t, "f3-a (other body)", items[0], chat.ItemRejected, 0)
	if items[0].Code != chat.RejectIDReused {
		t.Fatalf("rejected code = %q, want %q", items[0].Code, chat.RejectIDReused)
	}
	wantItem(t, "f3-b", items[1], chat.ItemOK, 2)
	var body string
	must(t, st.pgx.QueryRow(ctx, `SELECT body FROM messages WHERE conv_id = 7108 AND client_msg_id = 'f3-a'`).Scan(&body))
	if body != "body f3-a" || count(t, st, `SELECT count(*) FROM messages WHERE conv_id = 7108`) != 2 {
		t.Fatalf("stored body %q: the reused id must change nothing", body)
	}
	again, err := st.AppendBatch(ctx, batchOf(7108, 3, "f3-a"))
	must(t, err)
	wantItem(t, "f3-a (same body)", again[0], chat.ItemDup, 1)
}

// TestNoNotificationWithoutCommit: a refused append (fenced) rolls back, and Postgres drops
// notifications of rolled-back transactions, so nobody is woken for a message that doesn't exist.
func TestNoNotificationWithoutCommit(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	st := open(t)
	st.Append(ctx, msg(1, 5, "ok"))
	got := make(chan string, 4)
	ready := make(chan struct{})
	go st.Listen(ctx, OutboxChannel, func() { close(ready) }, func(p string) { got <- p })
	<-ready
	if _, _, err := st.Append(ctx, msg(2, 1, "fenced")); !errors.Is(err, conversation.ErrFenced) {
		t.Fatalf("err = %v, want ErrFenced", err)
	}
	select {
	case p := <-got:
		t.Fatalf("notified %q for a rolled-back message", p)
	case <-time.After(500 * time.Millisecond):
	}
}

// TestSkipNotify (ZL-M6, audit A3): cores poll the outbox and nobody LISTENs for outbox rows, and every
// notifying commit queues on Postgres' global notification lock. With SkipNotify a commit sends
// no notification; without it, it does.
func TestSkipNotify(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	st := open(t)
	got := make(chan string, 4)
	ready := make(chan struct{})
	go st.Listen(ctx, OutboxChannel, func() { close(ready) }, func(p string) { got <- p })
	<-ready
	msg := func(seq int64) chat.NewMessage {
		return chat.NewMessage{ConvID: 1, ServerID: seq, Epoch: 1, Partition: 1, SenderUser: "alice", SenderDevice: "phone",
			ClientMsgID: fmt.Sprint("n-", seq), Body: "x"}
	}
	st.SkipNotify = true
	if _, _, err := st.Append(ctx, msg(1)); err != nil {
		t.Fatal(err)
	}
	select {
	case p := <-got:
		t.Fatalf("notification %q with SkipNotify set", p)
	case <-time.After(300 * time.Millisecond):
	}
	st.SkipNotify = false
	if _, _, err := st.Append(ctx, msg(2)); err != nil {
		t.Fatal(err)
	}
	select {
	case p := <-got:
		if p != "1:2" {
			t.Fatalf("notification %q, want 1:2", p)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no notification without SkipNotify")
	}
}

// TestConcurrentAppendsGetDenseSeq covers Review Focus #3: 50 people in a group hit Enter at
// the same moment. Every message must get a distinct seq, and together they must be exactly
// 1..50 with no gap (a gap would make every client think it missed a message and SYNC).
func TestConcurrentAppendsGetDenseSeq(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	seq := appchat.NewSequencer(NewMessages(st))

	const n = 50
	var wg sync.WaitGroup
	var mu sync.Mutex
	var got []int64
	for i := range n {
		wg.Go(func() {
			m, _, err := seq.Append(ctx, 1, chat.NewMessage{ConvID: 1, SenderUser: "alice",
				SenderDevice: "phone", ClientMsgID: fmt.Sprintf("c-%d", i), Body: "hi"})
			if err != nil {
				t.Error(err)
				return
			}
			mu.Lock()
			got = append(got, m.ServerID)
			mu.Unlock()
		})
	}
	wg.Wait()
	sort.Slice(got, func(a, b int) bool { return got[a] < got[b] })
	for i, s := range got {
		if s != int64(i+1) {
			t.Fatalf("seqs = %v, want 1..%d", got, n)
		}
	}
	if len(got) != n {
		t.Fatalf("got %d seqs, want %d", len(got), n)
	}
}

// batchOf builds a batch from alice's phone to conv: one message per client id, with server_ids
// counting up from base (the adapter numbers the items it writes from ms[0].ServerID).
func batchOf(conv, base int64, ids ...string) []chat.NewMessage {
	out := make([]chat.NewMessage, len(ids))
	for i, id := range ids {
		out[i] = ptsMsg(conv, base+int64(i), id)
		out[i].Body = "body " + id
	}
	return out
}

// wantItem fails the test unless it has status st and, for ok/dup, server_id sid.
func wantItem(t *testing.T, name string, it chat.BatchItem, st chat.ItemStatus, sid int64) {
	t.Helper()
	if it.Status != st || (st != chat.ItemRejected && it.Msg.ServerID != sid) {
		t.Fatalf("%s = %s server_id %d (code %q), want %s server_id %d", name, it.Status, it.Msg.ServerID, it.Code, st, sid)
	}
}

// TestAppendBatchOneRangePerUser (spec §10 F2b): a batch of 4 in a 3-member conversation takes ONE
// user_updates row per member, pts_count 4 at the last server_id, and each item's pts is its own
// place in that range (end−3..end, count 1).
func TestAppendBatchOneRangePerUser(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7101, 7102)
	addMembers(t, st, 7101, "alice", "pts-bob", "pts-carol")
	addMembers(t, st, 7102, "alice", "pts-bob")
	_, _, err := st.Append(ctx, ptsMsg(7102, 1, "b-pre")) // pts-bob is not at 0
	must(t, err)
	before := map[string]int64{}
	for _, u := range []string{"alice", "pts-bob", "pts-carol"} {
		before[u] = ptsOf(t, st, u)
	}

	items, err := st.AppendBatch(ctx, batchOf(7101, 1, "b-1", "b-2", "b-3", "b-4"))
	must(t, err)
	if len(items) != 4 {
		t.Fatalf("items = %d, want 4", len(items))
	}
	var want []updateRow
	for u, b := range before {
		want = append(want, updateRow{User: u, Pts: b + 4, PtsCount: 4, Kind: "message", ServerID: 4})
		if got := ptsOf(t, st, u); got != b+4 {
			t.Errorf("user_pts[%s] = %d, want %d", u, got, b+4)
		}
	}
	slices.SortFunc(want, func(a, b updateRow) int { return strings.Compare(a.User, b.User) })
	if got := updatesOf(t, st, 7101); !slices.Equal(got, want) {
		t.Fatalf("user_updates = %+v\nwant %+v", got, want)
	}
	for i, it := range items {
		wantItem(t, fmt.Sprint("item ", i), it, chat.ItemOK, int64(i+1))
		if it.Msg.Body != fmt.Sprintf("body b-%d", i+1) || len(it.Msg.Pts) != 3 {
			t.Fatalf("item %d = %+v, want body b-%d with 3 pts", i, it.Msg, i+1)
		}
		for u, b := range before {
			if p := it.Msg.Pts[u]; p != (chat.UserPts{Pts: b + 1 + int64(i), PtsCount: 1}) {
				t.Errorf("item %d Pts[%s] = %+v, want {%d 1}", i, u, p, b+1+int64(i))
			}
		}
	}
	if n := count(t, st, `SELECT count(*) FROM outbox WHERE conv_id = 7101`); n != 4 {
		t.Fatalf("outbox rows = %d, want one per message (4)", n)
	}
}

// TestAppendBatchAllOrNothing (spec §6.1): a failure anywhere in the batch tx saves nothing: no
// message, no outbox row, no update row, user_pts as it was.
func TestAppendBatchAllOrNothing(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7103)
	addMembers(t, st, 7103, "alice", "pts-bob")
	before := map[string]int64{"alice": ptsOf(t, st, "alice"), "pts-bob": ptsOf(t, st, "pts-bob")}
	boom := errors.New("injected failure before COMMIT")
	st.Messages.beforeCommit = func(context.Context, pgx.Tx) error { return boom }
	if _, err := st.AppendBatch(ctx, batchOf(7103, 1, "n-1", "n-2", "n-3")); !errors.Is(err, boom) {
		t.Fatalf("AppendBatch err = %v, want the injected failure", err)
	}
	st.Messages.beforeCommit = nil
	for _, q := range []string{
		`SELECT count(*) FROM messages WHERE conv_id = 7103`,
		`SELECT count(*) FROM outbox WHERE conv_id = 7103`,
		`SELECT count(*) FROM user_updates WHERE conv_id = 7103`,
	} {
		if n := count(t, st, q); n != 0 {
			t.Errorf("%s = %d after the failed batch, want 0", q, n)
		}
	}
	for u, p := range before {
		if got := ptsOf(t, st, u); got != p {
			t.Errorf("user_pts[%s] = %d after the failed batch, want %d", u, got, p)
		}
	}
}

// TestAppendBatchDupInside (Review Focus #1): an item already stored comes back dup with its old
// server_id and pts; the new items get contiguous server_ids and one range of 2. Resending the
// whole batch (ACK lost) answers every item dup with the same server_id and pts, writing nothing.
func TestAppendBatchDupInside(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7104)
	addMembers(t, st, 7104, "alice", "pts-bob")
	old, _, err := st.Append(ctx, ptsMsg(7104, 1, "d-2"))
	must(t, err)
	b := batchOf(7104, 2, "d-1", "d-2", "d-3")
	b[1].Body = "hi" // the same content as the stored d-2
	items, err := st.AppendBatch(ctx, b)
	must(t, err)
	wantItem(t, "d-1", items[0], chat.ItemOK, 2)
	wantItem(t, "d-2", items[1], chat.ItemDup, 1)
	wantItem(t, "d-3", items[2], chat.ItemOK, 3)
	if !maps.Equal(items[1].Msg.Pts, old.Pts) {
		t.Fatalf("dup Pts = %v, want the original %v", items[1].Msg.Pts, old.Pts)
	}
	end := ptsOf(t, st, "pts-bob")
	if items[0].Msg.Pts["pts-bob"] != (chat.UserPts{Pts: end - 1, PtsCount: 1}) || items[2].Msg.Pts["pts-bob"] != (chat.UserPts{Pts: end, PtsCount: 1}) {
		t.Fatalf("ok items pts = %v, %v; want %d and %d", items[0].Msg.Pts, items[2].Msg.Pts, end-1, end)
	}
	want := []updateRow{
		{"alice", 1, 1, "message", 1}, {"alice", 3, 2, "message", 3},
		{"pts-bob", 1, 1, "message", 1}, {"pts-bob", 3, 2, "message", 3},
	}
	if got := updatesOf(t, st, 7104); !slices.Equal(got, want) {
		t.Fatalf("user_updates = %+v\nwant %+v", got, want)
	}

	for i := range b {
		b[i].ServerID = 4 + int64(i) // the Sequencer's next free ids; a resend must not use them
	}
	again, err := st.AppendBatch(ctx, b)
	must(t, err)
	for i, it := range again {
		wantItem(t, fmt.Sprint("resent item ", i), it, chat.ItemDup, items[i].Msg.ServerID)
		if !maps.Equal(it.Msg.Pts, items[i].Msg.Pts) {
			t.Fatalf("resent item %d Pts = %v, want the first ACK's %v", i, it.Msg.Pts, items[i].Msg.Pts)
		}
	}
	if got := updatesOf(t, st, 7104); !slices.Equal(got, want) {
		t.Fatalf("user_updates after the resend = %+v\nwant %+v (nothing new)", got, want)
	}
	if n := count(t, st, `SELECT count(*) FROM messages WHERE conv_id = 7104`); n != 3 {
		t.Fatalf("messages = %d after the resend, want 3", n)
	}
}

// TestAppendBatchRejectsItem (Ruling R3): an item whose client_msg_id was used in another conv is
// rejected (id_reused) on its own; the other items commit with contiguous server_ids.
func TestAppendBatchRejectsItem(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7105, 7106)
	addMembers(t, st, 7105, "alice", "pts-bob")
	addMembers(t, st, 7106, "alice", "pts-bob")
	_, _, err := st.Append(ctx, ptsMsg(7106, 1, "r-x"))
	must(t, err)
	items, err := st.AppendBatch(ctx, batchOf(7105, 1, "r-a", "r-x", "r-b"))
	must(t, err)
	wantItem(t, "r-a", items[0], chat.ItemOK, 1)
	wantItem(t, "r-x", items[1], chat.ItemRejected, 0)
	wantItem(t, "r-b", items[2], chat.ItemOK, 2)
	if items[1].Code != chat.RejectIDReused {
		t.Fatalf("rejected code = %q, want %q", items[1].Code, chat.RejectIDReused)
	}
	if n := count(t, st, `SELECT count(*) FROM messages WHERE conv_id = 7105`); n != 2 {
		t.Fatalf("messages in 7105 = %d, want 2", n)
	}
	if rows := updatesOf(t, st, 7105); len(rows) != 2 || rows[0].PtsCount != 2 || rows[0].ServerID != 2 {
		t.Fatalf("user_updates = %+v, want one range of 2 at server_id 2 per member", rows)
	}
}

// TestAppendBatchNoDevSeq (spec §6.1: v1 has no dev_seq): two batches from one device commit in
// the order they arrive, with nothing but dedupe to pass, and messages has no dev_seq/inc columns.
func TestAppendBatchNoDevSeq(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 7107)
	addMembers(t, st, 7107, "alice", "pts-bob")
	for _, b := range [][]chat.NewMessage{batchOf(7107, 1, "o-1", "o-2"), batchOf(7107, 3, "o-3", "o-4")} {
		items, err := st.AppendBatch(ctx, b)
		must(t, err)
		for i, it := range items {
			wantItem(t, b[i].ClientMsgID, it, chat.ItemOK, b[i].ServerID)
		}
	}
	rows, err := st.pgx.Query(ctx, `SELECT client_msg_id FROM messages WHERE conv_id = 7107 ORDER BY server_id`)
	must(t, err)
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	must(t, err)
	if !slices.Equal(ids, []string{"o-1", "o-2", "o-3", "o-4"}) {
		t.Fatalf("order = %v, want o-1..o-4", ids)
	}
	if n := count(t, st, `SELECT count(*) FROM information_schema.columns
		WHERE table_schema = current_schema() AND table_name = 'messages' AND column_name IN ('dev_seq', 'inc')`); n != 0 {
		t.Fatalf("messages still has %d of dev_seq/inc", n)
	}
}
