package postgres

import (
	"context"
	"errors"
	"fmt"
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

// TestDevSeqOrder: dev_seq must be exactly last+1 for (user, device, conv). A gap means an
// earlier message is still on its way (or got "retry"), so this one must NOT commit yet.
func TestDevSeqOrder(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, dmsg(1, 1, "d-1")); err != nil {
		t.Fatal(err)
	}
	_, _, err := st.Append(ctx, dmsg(2, 3, "d-3"))
	var ooo *chat.OutOfOrderError
	if !errors.As(err, &ooo) || ooo.Expect != 2 {
		t.Fatalf("err = %v, want OutOfOrderError{Expect: 2}", err)
	}
	if _, _, err := st.Append(ctx, dmsg(2, 2, "d-2")); err != nil {
		t.Fatalf("dev_seq 2 after 1: %v", err)
	}
}

// TestDevSeqRetryIsDup (Review Focus #2): a retry of an already committed message carries an
// OLD dev_seq. Dedupe runs first, so it is answered as a duplicate, not "out of order".
func TestDevSeqRetryIsDup(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	st.Append(ctx, dmsg(1, 1, "d-1"))
	st.Append(ctx, dmsg(2, 2, "d-2"))
	_, dup, err := st.Append(ctx, dmsg(3, 1, "d-1"))
	if err != nil || !dup {
		t.Fatalf("retry of d-1: dup=%v err=%v, want dup", dup, err)
	}
}

// TestDevSeqZeroIsUnchecked: dev_seq 0 is the legacy "no pipelining" client; never refused.
func TestDevSeqZeroIsUnchecked(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, dmsg(1, 1, "d-1")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.Append(ctx, dmsg(2, 0, "legacy")); err != nil {
		t.Fatalf("legacy send refused: %v", err)
	}
}

// TestDevSeqScopedByIncarnation (review 2, finding #1): a device that lost its state starts a
// NEW incarnation and numbers from 1 again. That must be accepted, and must not interleave with
// the old incarnation's numbering (the old bug let new-4 commit before new-1..3).
func TestDevSeqScopedByIncarnation(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	for i := int64(1); i <= 3; i++ {
		m := dmsg(i, i, fmt.Sprintf("old-%d", i))
		m.Inc = "A"
		if _, _, err := st.Append(ctx, m); err != nil {
			t.Fatal(err)
		}
	}
	m := dmsg(4, 4, "new-4")
	m.Inc = "B"
	var ooo *chat.OutOfOrderError
	if _, _, err := st.Append(ctx, m); !errors.As(err, &ooo) || ooo.Expect != 1 {
		t.Fatalf("new incarnation dev 4 first: err = %v, want out_of_order expect 1", err)
	}
	m = dmsg(4, 1, "new-1")
	m.Inc = "B"
	if _, _, err := st.Append(ctx, m); err != nil {
		t.Fatalf("new incarnation dev 1: %v", err)
	}
}

// TestDevSeqUniqueBackstop (finding #6): two different messages with the same
// (user, device, inc, conv, dev_seq) must be impossible even if two owners both passed the
// check during a handover. The unique index is the database-level guarantee.
func TestDevSeqUniqueBackstop(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	m := dmsg(1, 1, "x-1")
	m.Inc = "A"
	if _, _, err := st.Append(ctx, m); err != nil {
		t.Fatal(err)
	}
	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	// A raw INSERT skips Append's registration, and messages now has a foreign key to devices.
	if _, err := conn.Exec(ctx, `INSERT INTO users (user_id, display_name) VALUES ('alice', 'alice') ON CONFLICT DO NOTHING;
		INSERT INTO devices (user_id, device_id) VALUES ('alice', 'phone') ON CONFLICT DO NOTHING`); err != nil {
		t.Fatal(err)
	}
	_, err = conn.Exec(ctx, `INSERT INTO messages (conv_id, server_id, server_msg_id, sender_user, sender_device,
		client_msg_id, body, epoch, dev_seq, inc) VALUES (1, 2, gen_random_uuid(), 'alice', 'phone', 'x-2', 'b', 1, 1, 'A')`)
	if err == nil {
		t.Fatal("a second message with the same dev_seq was accepted")
	}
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

// TestOutOfOrderErrorMessage: the text carries the dev_seq the client must resume from.
func TestOutOfOrderErrorMessage(t *testing.T) {
	if got := (&chat.OutOfOrderError{Expect: 7}).Error(); !strings.Contains(got, "7") {
		t.Fatalf("message %q does not name the expected dev_seq", got)
	}
}
