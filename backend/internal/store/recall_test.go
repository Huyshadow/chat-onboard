package store

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/contract/proto"
)

// recall builds alice's (phone) recall of seq ref in conv 1, to be stored at seq.
func recall(seq, ref int64, clientID string) NewMessage {
	m := msg(seq, 1, clientID)
	m.Body, m.Kind, m.RefSeq = "", proto.KindRecall, ref
	return m
}

// TestRecallBlanksOriginal (decisions 1-3): the recall is its own row, the original loses its
// text AND its attachment, other members lose the file, the owner keeps it, and a retry of the
// recall is a duplicate, not a refusal (decision 6).
func TestRecallBlanksOriginal(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	m, err := st.CreateMedia(ctx, Media{ID: uuid.NewString(), Owner: "alice", SHA256: "rc",
		Size: 1, Mime: "image/png", Name: "a.png", ChunkSize: 524288})
	must(t, err)
	must(t, st.CompleteMedia(ctx, m.ID))
	orig := msg(1, 1, "o-1")
	orig.Body = "secret"
	orig.Attachment = &proto.Attachment{MediaID: m.ID, Name: "a.png", Size: 1, Mime: "image/png", SHA256: "rc"}
	if _, _, err := st.Append(ctx, orig); err != nil {
		t.Fatal(err)
	}

	ev, dup, err := st.Append(ctx, recall(2, 1, "r-1"))
	if err != nil || dup {
		t.Fatalf("recall: dup=%v err=%v", dup, err)
	}
	if ev.Kind != proto.KindRecall || ev.RefSeq != 1 || ev.Body != "" || ev.Recalled {
		t.Fatalf("event = %+v, want kind recall, ref 1, empty body", ev)
	}
	page, err := st.Range(ctx, 1, 0, 10)
	must(t, err)
	if len(page) != 2 {
		t.Fatalf("range = %+v, want 2 rows", page)
	}
	if o := page[0]; !o.Recalled || o.Body != "" || o.Attachment != nil || o.Kind != "" {
		t.Fatalf("original = %+v, want recalled, blank, no attachment, normal kind", o)
	}
	if ok, _ := st.CanReadMedia(ctx, m.ID, "bob"); ok {
		t.Fatal("bob can still read a file whose only message was recalled")
	}
	if ok, _ := st.CanReadMedia(ctx, m.ID, "alice"); !ok {
		t.Fatal("the owner lost access to her own upload")
	}
	again, dup, err := st.Append(ctx, recall(3, 1, "r-1"))
	if err != nil || !dup || again.Seq != 2 {
		t.Fatalf("retry of recall: seq=%d dup=%v err=%v, want the original seq 2 as dup", again.Seq, dup, err)
	}
}

// TestRecallRefused (decision 4): someone else's message, an unknown seq, a message older than
// 24h, a recall row, and an already-recalled message are all ErrNotAllowed, and none of them
// writes a row.
func TestRecallRefused(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	bobs := msg(1, 1, "b-1")
	bobs.SenderUser, bobs.SenderDevice = "bob", "pc"
	for _, m := range []NewMessage{bobs, msg(2, 1, "a-2"), msg(3, 1, "a-3")} {
		if _, _, err := st.Append(ctx, m); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := st.pool.Exec(ctx,
		`UPDATE messages SET created_at = now() - interval '25 hours' WHERE conv_id = 1 AND seq = 2`); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.Append(ctx, recall(4, 3, "r-4")); err != nil {
		t.Fatalf("valid recall: %v", err)
	}

	for _, c := range []struct {
		name string
		ref  int64
	}{{"bob's message", 1}, {"unknown seq", 99}, {"older than 24h", 2}, {"a recall row", 4}, {"already recalled", 3}} {
		_, _, err := st.Append(ctx, recall(5, c.ref, "x-"+c.name))
		if !errors.Is(err, ErrNotAllowed) {
			t.Errorf("%s: err = %v, want ErrNotAllowed", c.name, err)
		}
	}
	if max, _ := st.MaxSeq(ctx, 1); max != 4 {
		t.Fatalf("max seq = %d, want 4 (no refused recall was written)", max)
	}
}

// TestRecallConcurrent (decision 7): alice's phone and laptop recall the same message at the
// same moment. The row lock makes one wait; it then sees recalled_at and is refused.
func TestRecallConcurrent(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "o-1")); err != nil {
		t.Fatal(err)
	}
	phone, pc := recall(2, 1, "r-phone"), recall(2, 1, "r-pc")
	pc.SenderDevice = "pc"
	errs := make([]error, 2)
	var wg sync.WaitGroup
	for i, m := range []NewMessage{phone, pc} {
		wg.Go(func() { _, _, errs[i] = st.Append(ctx, m) })
	}
	wg.Wait()
	ok, refused := 0, 0
	for _, err := range errs {
		switch {
		case err == nil:
			ok++
		case errors.Is(err, ErrNotAllowed):
			refused++
		default:
			t.Fatalf("unexpected error: %v", err)
		}
	}
	if ok != 1 || refused != 1 {
		t.Fatalf("ok=%d refused=%d, want exactly one of each", ok, refused)
	}
}

// TestClaimStaleCarriesRecall (Review Focus #2): when the sweeper delivers a recall, the
// message it hands to fan-out must still say kind recall / ref_seq, and the original must
// arrive blank and marked, or receivers would show an empty normal message.
func TestClaimStaleCarriesRecall(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "o-1")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.Append(ctx, recall(2, 1, "r-1")); err != nil {
		t.Fatal(err)
	}
	got := map[int64]proto.Message{}
	if _, err := st.ClaimStale(ctx, 0, 10, func(m proto.Message) error { got[m.Seq] = m; return nil }); err != nil {
		t.Fatal(err)
	}
	if ev := got[2]; ev.Kind != proto.KindRecall || ev.RefSeq != 1 {
		t.Fatalf("swept event = %+v, want kind recall ref 1", ev)
	}
	if o := got[1]; !o.Recalled || o.Body != "" {
		t.Fatalf("swept original = %+v, want recalled and blank", o)
	}
}

// TestSendersIn (decision 16): the people a receipt for (from, to] concerns are the distinct
// senders of normal messages there, minus the reader. A recall row adds nobody; a recalled
// original keeps kind 'msg', so its sender still counts.
func TestSendersIn(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	in2 := func(seq int64, user, id string) NewMessage {
		return NewMessage{ConvID: 2, Seq: seq, Epoch: 1, Partition: 2, SenderUser: user,
			SenderDevice: "pc", ClientMsgID: id, Body: "x"}
	}
	carolRecalls4 := in2(5, "carol", "r-5")
	carolRecalls4.Body, carolRecalls4.Kind, carolRecalls4.RefSeq = "", proto.KindRecall, 4
	for _, m := range []NewMessage{in2(1, "alice", "1"), in2(2, "bob", "2"), in2(3, "alice", "3"),
		in2(4, "carol", "4"), carolRecalls4} {
		if _, _, err := st.Append(ctx, m); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range []struct {
		from, to int64
		except   string
		want     string
	}{
		{0, 5, "carol", "alice,bob"},
		{2, 5, "bob", "alice,carol"}, // seq 4 was recalled but is still carol's 'msg'
		{0, 5, "alice", "bob,carol"},
		{4, 5, "alice", ""}, // only the recall row: nobody to tell
	} {
		got, err := st.SendersIn(ctx, 2, c.from, c.to, c.except)
		must(t, err)
		if s := strings.Join(got, ","); s != c.want {
			t.Errorf("SendersIn(%d, %d, except %s) = %q, want %q", c.from, c.to, c.except, s, c.want)
		}
	}
}

// TestRecallRaceIsDuplicate (decision 6): two Appends of the same recall overlap, both pass the
// dedupe SELECT before either commits, and queue on the original's row lock. The loser must
// then answer with the winner's row as a duplicate, not ErrNotAllowed, because not_allowed is
// final and the client would show an error for a recall that really happened. A blocker
// transaction holds the lock until both Appends are provably waiting, so the race is not left
// to timing.
func TestRecallRaceIsDuplicate(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "o-1")); err != nil {
		t.Fatal(err)
	}
	blocker, err := st.pool.Begin(ctx)
	must(t, err)
	defer blocker.Rollback(ctx)
	if _, err := blocker.Exec(ctx, `SELECT 1 FROM messages WHERE conv_id = 1 AND seq = 1 FOR UPDATE`); err != nil {
		t.Fatal(err)
	}

	type result struct {
		m   proto.Message
		dup bool
		err error
	}
	results := make(chan result, 2)
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() {
			m, dup, err := st.Append(ctx, recall(2, 1, "r-1"))
			results <- result{m, dup, err}
		})
	}

	deadline := time.Now().Add(10 * time.Second)
	for {
		var waiting int
		must(t, st.pool.QueryRow(ctx,
			`SELECT count(*) FROM pg_stat_activity
			  WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&waiting))
		if waiting == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d backends waiting on the lock after 10s, want 2", waiting)
		}
		time.Sleep(5 * time.Millisecond)
	}
	must(t, blocker.Commit(ctx))
	wg.Wait()
	close(results)

	var fresh, dups int
	for r := range results {
		if r.err != nil {
			t.Fatalf("append: %v, want no error from either side", r.err)
		}
		if r.m.Seq != 2 {
			t.Fatalf("append returned seq %d, want 2", r.m.Seq)
		}
		if r.dup {
			dups++
		} else {
			fresh++
		}
	}
	if fresh != 1 || dups != 1 {
		t.Fatalf("fresh=%d dup=%d, want exactly one of each", fresh, dups)
	}
}
