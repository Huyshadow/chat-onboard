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

// msg builds a NewMessage for conv 1 from alice's phone.
func msg(clientID string) chat.NewMessage {
	return chat.NewMessage{ConvID: 1, SenderUser: "alice", SenderDevice: "phone", ClientMsgID: clientID, Body: "hi"}
}

// recall builds alice's (phone) recall of the message ref in conv 1.
func recall(ref int64, clientID string) chat.NewMessage {
	m := msg(clientID)
	m.Body, m.Kind, m.RefServerID = "", proto.KindRecall, ref
	return m
}

// must fails the test on error.
func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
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
	orig := msg("o-1")
	orig.Body = "secret"
	orig.Attachment = &chat.Attachment{MediaID: m.ID, Name: "a.png", Size: 1, Mime: "image/png", SHA256: "rc"}
	if _, _, err := msgs.Save(ctx, orig, 1, nil); err != nil {
		t.Fatal(err)
	}

	ev, dup, err := msgs.Save(ctx, recall(1, "r-1"), 2, nil)
	if err != nil || dup {
		t.Fatalf("recall: dup=%v err=%v", dup, err)
	}
	if ev.Kind != proto.KindRecall || ev.RefServerID != 1 || ev.Body != "" || ev.Recalled {
		t.Fatalf("event = %+v, want kind recall, ref 1, empty body", ev)
	}
	page, _, err := msgs.History(ctx, 1, 0, 10)
	must(t, err)
	if len(page) != 2 {
		t.Fatalf("history = %+v, want 2 rows", page)
	}
	if o := page[1]; !o.Recalled || o.Body != "" || o.Attachment != nil || o.Kind != "" {
		t.Fatalf("original = %+v, want recalled, blank, no attachment, normal kind", o)
	}
	if ok, _ := st.CanReadMedia(ctx, m.ID, "bob"); ok {
		t.Fatal("bob can still read a file whose only message was recalled")
	}
	if ok, _ := st.CanReadMedia(ctx, m.ID, "alice"); !ok {
		t.Fatal("the owner lost access to her own upload")
	}
	again, dup, err := msgs.Save(ctx, recall(1, "r-1"), 3, nil)
	if err != nil || !dup || again.ServerID != 2 {
		t.Fatalf("retry of recall: server_id=%d dup=%v err=%v, want the original 2 as dup", again.ServerID, dup, err)
	}
}

// TestRecallIsAudited: a recall writes its audit row in the same transaction as the recall
// itself, so there is never a recall without its record, or a record of a recall that rolled
// back. A duplicate (retried) recall is not a new action and writes nothing.
func TestRecallIsAudited(t *testing.T) {
	st := openStore(t)
	msgs := postgres.NewMessages(st)
	ctx := context.Background()
	if _, _, err := msgs.Save(ctx, msg("m1"), 1, nil); err != nil {
		t.Fatal(err)
	}
	for i := range 2 { // the second is a retry, with the new id its core minted
		if _, _, err := msgs.Save(ctx, recall(1, "r1"), int64(2+i), nil); err != nil {
			t.Fatal(err)
		}
	}
	tail, err := st.AuditTail(ctx, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(tail) != 1 || tail[0].Action != "message.recall" || tail[0].Object != "conv/1/msg/1" || tail[0].ActorUser != "alice" {
		t.Fatalf("audit = %+v, want one message.recall of conv/1/msg/1 by alice", tail)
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
	if _, _, err := msgs.Save(ctx, msg("m-1"), 1, nil); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		must(t, st.Migrate(ctx))
	}
	if page, _, _ := msgs.History(ctx, 1, 0, 10); len(page) != 1 {
		t.Fatalf("%d messages after migrate, want 1", len(page))
	}
	if ok, _ := st.IsMember(ctx, 1, "alice"); !ok {
		t.Fatal("seed membership lost after migrate")
	}
}

// TestRecallAuditRowVerifiesInChain: the adapter keeps its own copy of the audit hash and lock
// key to write a recall's record in the recall's transaction. The legacy store's verifier must
// accept that row, so the two copies cannot drift apart unnoticed.
func TestRecallAuditRowVerifiesInChain(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	msgs := postgres.NewMessages(st)
	if _, _, err := msgs.Save(ctx, msg("m1"), 1, nil); err != nil {
		t.Fatal(err)
	}
	if _, _, err := msgs.Save(ctx, recall(1, "r1"), 2, nil); err != nil {
		t.Fatal(err)
	}
	rep, err := st.VerifyAudit(ctx)
	if err != nil || rep.Rows != 1 || rep.BadID != 0 {
		t.Fatalf("report = %+v err %v, want 1 row that verifies", rep, err)
	}
}
