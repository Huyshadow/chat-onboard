package postgres_test

import (
	"context"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	appmedia "github.com/huydang/backend/internal/core/application/media"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// openStore gives each test a legacy Store (which shares its pool with the postgres adapter) on a
// freshly reset database. The tests below still need store features that have not moved yet.
func openStore(t *testing.T) *postgres.Pool {
	t.Helper()
	st, err := postgres.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	return st
}

// msg builds a NewMessage for conv 1 / partition 1 from alice's phone.
func msg(seq, epoch int64, clientID string) chat.NewMessage {
	return chat.NewMessage{ConvID: 1, ServerID: seq, Epoch: epoch, Partition: 1,
		SenderUser: "alice", SenderDevice: "phone", ClientMsgID: clientID, Body: "hi"}
}

// recall builds alice's (phone) recall of seq ref in conv 1, to be stored at seq.
func recall(seq, ref int64, clientID string) chat.NewMessage {
	m := msg(seq, 1, clientID)
	m.Body, m.Kind, m.RefSeq = "", proto.KindRecall, ref
	return m
}

// must fails the test on error.
func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// age moves every outbox row back in time, as if its core died that long ago. It uses
// testenv.URL, not PGURL: PGURL would reset the database and erase the rows to age.
func age(t *testing.T, d time.Duration) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, `UPDATE outbox SET created_at = created_at - $1::interval`, d.String()); err != nil {
		t.Fatal(err)
	}
}

// TestRecallBlanksOriginal (decisions 1-3): the recall is its own row, the original loses its
// text AND its attachment, other members lose the file, the owner keeps it, and a retry of the
// recall is a duplicate, not a refusal (decision 6).
func TestRecallBlanksOriginal(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	msgs := postgres.NewMessages(st)
	m, err := st.CreateMedia(ctx, appmedia.Media{ID: uuid.NewString(), Owner: "alice", SHA256: "rc",
		Size: 1, Mime: "image/png", Name: "a.png", ChunkSize: 524288})
	must(t, err)
	must(t, st.CompleteMedia(ctx, m.ID))
	orig := msg(1, 1, "o-1")
	orig.Body = "secret"
	orig.Attachment = &chat.Attachment{MediaID: m.ID, Name: "a.png", Size: 1, Mime: "image/png", SHA256: "rc"}
	if _, _, err := msgs.Append(ctx, orig); err != nil {
		t.Fatal(err)
	}

	ev, dup, err := msgs.Append(ctx, recall(2, 1, "r-1"))
	if err != nil || dup {
		t.Fatalf("recall: dup=%v err=%v", dup, err)
	}
	if ev.Kind != proto.KindRecall || ev.RefSeq != 1 || ev.Body != "" || ev.Recalled {
		t.Fatalf("event = %+v, want kind recall, ref 1, empty body", ev)
	}
	page, err := msgs.Range(ctx, 1, 0, 10)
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
	again, dup, err := msgs.Append(ctx, recall(3, 1, "r-1"))
	if err != nil || !dup || again.ServerID != 2 {
		t.Fatalf("retry of recall: seq=%d dup=%v err=%v, want the original seq 2 as dup", again.ServerID, dup, err)
	}
}

// TestRecallIsAudited: a recall writes its audit row in the same transaction as the recall
// itself, so there is never a recall without its record, or a record of a recall that rolled
// back. A duplicate (retried) recall is not a new action and writes nothing.
func TestRecallIsAudited(t *testing.T) {
	st := openStore(t)
	msgs := postgres.NewMessages(st)
	ctx := context.Background()
	if _, _, err := msgs.Append(ctx, msg(1, 1, "m1")); err != nil {
		t.Fatal(err)
	}
	rc := chat.NewMessage{ConvID: 1, ServerID: 2, Epoch: 1, Partition: 1, SenderUser: "alice", SenderDevice: "phone",
		ClientMsgID: "r1", Kind: proto.KindRecall, RefSeq: 1}
	for range 2 { // the second is a retry
		if _, _, err := msgs.Append(ctx, rc); err != nil {
			t.Fatal(err)
		}
	}
	tail, err := st.AuditTail(ctx, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(tail) != 1 || tail[0].Action != "message.recall" || tail[0].Object != "conv/1/seq/1" || tail[0].ActorUser != "alice" {
		t.Fatalf("audit = %+v, want one message.recall of conv/1/seq/1 by alice", tail)
	}
	if time.Since(tail[0].At) > time.Minute {
		t.Fatalf("audit time %v is not now", tail[0].At)
	}
}

// TestMigrateIsIdempotent: `chat migrate` is rerun on every deploy; running it over a database
// with data must neither fail nor touch the rows.
func TestMigrateIsIdempotent(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	msgs := postgres.NewMessages(st)
	if _, _, err := msgs.Append(ctx, msg(1, 1, "m-1")); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		must(t, st.Migrate(ctx))
	}
	if max, _ := postgres.NewMessages(st).MaxSeq(ctx, 1); max != 1 {
		t.Fatalf("max seq %d after migrate, want 1", max)
	}
	if ok, _ := st.IsMember(ctx, 1, "alice"); !ok {
		t.Fatal("seed membership lost after migrate")
	}
}

// TestOutboxWrittenWithMessage: the outbox row is part of the message's transaction. Fresh
// rows are not "stale", so the sweeper leaves them to the fast path; old ones it claims,
// hands to fn, and deletes.
func TestOutboxWrittenWithMessage(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	msgs := postgres.NewMessages(st)
	if _, _, err := msgs.Append(ctx, msg(1, 1, "o-1")); err != nil {
		t.Fatal(err)
	}
	n, err := st.ClaimStale(ctx, 2*time.Second, 10, func(chat.Message) error { return nil })
	if err != nil || n != 0 {
		t.Fatalf("fresh row claimed: n=%d err=%v", n, err)
	}
	age(t, 5*time.Second)
	var got []chat.Message
	n, err = st.ClaimStale(ctx, 2*time.Second, 10, func(m chat.Message) error { got = append(got, m); return nil })
	if err != nil || n != 1 || got[0].ServerID != 1 || got[0].Body != "hi" {
		t.Fatalf("claim: n=%d err=%v got=%+v", n, err, got)
	}
	n, _ = st.ClaimStale(ctx, 2*time.Second, 10, func(chat.Message) error { return nil })
	if n != 0 {
		t.Fatalf("row not deleted after a successful fan-out (claimed again: %d)", n)
	}
}

// TestRecallAuditRowVerifiesInChain: the adapter keeps its own copy of the audit hash and lock
// key to write a recall's record in the recall's transaction. The legacy store's verifier must
// accept that row, so the two copies cannot drift apart unnoticed.
func TestRecallAuditRowVerifiesInChain(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	msgs := postgres.NewMessages(st)
	if _, _, err := msgs.Append(ctx, msg(1, 1, "m1")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := msgs.Append(ctx, recall(2, 1, "r1")); err != nil {
		t.Fatal(err)
	}
	rep, err := st.VerifyAudit(ctx)
	if err != nil || rep.Rows != 1 || rep.BadID != 0 {
		t.Fatalf("report = %+v err %v, want 1 row that verifies", rep, err)
	}
}
