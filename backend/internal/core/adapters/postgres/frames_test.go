package postgres

import (
	"context"
	"fmt"
	"testing"
	"time"

	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/testenv"
)

// pgFixture sets up members and messages with the same SQL and Append the app uses.
type pgFixture struct {
	t *testing.T
	p *Pool
}

func (f pgFixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.p.pgx.Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatalf("%s: %v", sql, err)
	}
}

func (f pgFixture) AddMember(conv int64, user string) {
	f.exec(`INSERT INTO users (user_id, display_name) VALUES ($1, $1) ON CONFLICT DO NOTHING`, user)
	f.exec(`INSERT INTO conversations (conv_id) VALUES ($1) ON CONFLICT DO NOTHING`, conv)
	f.exec(`INSERT INTO conv_members (conv_id, user_id) VALUES ($1, $2)
	        ON CONFLICT (conv_id, user_id) DO UPDATE SET left_at = NULL`, conv, user)
}

func (f pgFixture) RemoveMember(conv int64, user string) {
	f.exec(`UPDATE conv_members SET left_at = now() WHERE conv_id = $1 AND user_id = $2`, conv, user)
}

func (f pgFixture) append(m chat.NewMessage) {
	f.t.Helper()
	m.Epoch, m.Partition = 1, conversation.PartitionOf(m.ConvID)
	if _, _, err := NewMessages(f.p).Append(context.Background(), m); err != nil {
		f.t.Fatalf("append %+v: %v", m, err)
	}
}

func (f pgFixture) maxSeq(conv int64) int64 {
	var n int64
	if err := f.p.pgx.QueryRow(context.Background(), `SELECT COALESCE(max(seq), 0) FROM messages WHERE conv_id = $1`, conv).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

func (f pgFixture) AddMessage(conv, seq int64) {
	f.append(chat.NewMessage{ConvID: conv, Seq: seq, SenderUser: "alice", SenderDevice: "phone",
		ClientMsgID: fmt.Sprintf("m-%d-%d", conv, seq), Body: "hi"})
}

// Recall sends a real recall, so blankRecalled is what clears the frame.
func (f pgFixture) Recall(conv, seq int64) {
	f.append(chat.NewMessage{ConvID: conv, Seq: f.maxSeq(conv) + 1, SenderUser: "alice", SenderDevice: "phone",
		ClientMsgID: fmt.Sprintf("r-%d-%d", conv, seq), Kind: "recall", RefSeq: seq})
}

func openFrames(t *testing.T) (*Frames, pgFixture) {
	t.Helper()
	p, err := Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	return NewFrames(p), pgFixture{t: t, p: p}
}

// TestFramesStoreContract: Postgres passes the same suite as the in-memory store, including the
// two-clicks-at-once rounds (the row lock, not a mutex, decides them here).
func TestFramesStoreContract(t *testing.T) {
	appreaction.RunStoreContract(t, func(t *testing.T) (appreaction.FrameStore, appreaction.StoreFixture) {
		return openFrames(t)
	})
}

func setupFramed(t *testing.T) (*appreaction.Service, *Frames, pgFixture) {
	t.Helper()
	store, fx := openFrames(t)
	for _, u := range []string{"alice", "bob"} {
		fx.AddMember(1, u)
	}
	fx.AddMessage(1, 1)
	s := appreaction.NewService(appreaction.Deps{Store: store})
	if d, err := s.Apply(context.Background(), reaction.Actor{User: "alice", Device: "phone"},
		reaction.FrameOp{Kind: reaction.OpSelect, OpID: "o1", Conv: 1, Seq: 1, ReactID: appreaction.ReactLike}); err != nil || d.Code != reaction.Applied {
		t.Fatalf("select = %+v, %v", d, err)
	}
	return s, store, fx
}

// TestFrameRowAndRecall: the frame lives in message_frames with its owner, the revision on the
// message; a recall deletes the frame row and keeps the revision.
func TestFrameRowAndRecall(t *testing.T) {
	_, store, fx := setupFramed(t)
	ctx := context.Background()
	var owner, key string
	var rev int64
	if err := store.p.pgx.QueryRow(ctx, `SELECT f.updated_by, f.react_key, m.reaction_revision
		FROM message_frames f JOIN messages m ON m.conv_id = f.conv_id AND m.seq = f.message_seq
		WHERE f.conv_id = 1 AND f.message_seq = 1`).Scan(&owner, &key, &rev); err != nil {
		t.Fatal(err)
	}
	if owner != "alice" || key != "like" || rev != 1 {
		t.Fatalf("frame row = %s %s rev %d", owner, key, rev)
	}
	fx.Recall(1, 1)
	var frames int
	if err := store.p.pgx.QueryRow(ctx, `SELECT count(*), (SELECT reaction_revision FROM messages WHERE conv_id = 1 AND seq = 1)
		FROM message_frames`).Scan(&frames, &rev); err != nil || frames != 0 || rev != 1 {
		t.Fatalf("after recall: %d frame rows, revision %d (err %v), want 0 and 1", frames, rev, err)
	}
}

// TestFrameEventGoesThroughTheOutbox: the event commits with an outbox row; the sweeper hands it to
// fan-out as an event (not as the message it is about) and deletes the row.
func TestFrameEventGoesThroughTheOutbox(t *testing.T) {
	_, store, _ := setupFramed(t)
	ctx := context.Background()
	// Message 1's own row and the frame event's row.
	var got []appdelivery.Outboxed
	time.Sleep(10 * time.Millisecond)
	n, err := store.p.ClaimOutbox(ctx, 0, 10, func(o appdelivery.Outboxed) error {
		got = append(got, o)
		return nil
	})
	if err != nil || n != 2 || len(got) != 2 {
		t.Fatalf("ClaimStale = %d, %v, %+v", n, err, got)
	}
	if got[0].Event != nil || got[0].Msg.Seq != 1 || got[0].Msg.EventSeq != 1 {
		t.Fatalf("first row = %+v, want message 1 (event 1)", got[0])
	}
	ev := got[1].Event
	if ev == nil || ev.Kind != reaction.EventFrameSelected || ev.EventSeq != 2 || ev.MessageSeq != 1 || ev.OpID != "o1" ||
		ev.ReactID != appreaction.ReactLike || ev.Revision != 1 || ev.ActorUser != "alice" || ev.ActorDevice != "phone" {
		t.Fatalf("second row = %+v, want the frame event", got[1])
	}
	var left int
	store.p.pgx.QueryRow(ctx, `SELECT count(*) FROM outbox`).Scan(&left)
	if left != 0 {
		t.Fatalf("%d outbox rows left", left)
	}
}

// TestHistoryCarriesFrameAndEventSeq: a SYNC page tells a client that missed the events which
// frame each message has and which event created it.
func TestHistoryCarriesFrameAndEventSeq(t *testing.T) {
	_, store, fx := setupFramed(t)
	fx.AddMessage(1, 2)
	page, err := NewMessages(store.p).Range(context.Background(), 1, 0, 10)
	if err != nil || len(page) != 2 {
		t.Fatalf("Range = %+v, %v", page, err)
	}
	if page[0].EventSeq != 1 || page[0].FrameReactID != appreaction.ReactLike || page[0].FrameRevision != 1 {
		t.Fatalf("message 1 = %+v", page[0])
	}
	if page[1].EventSeq != 3 || page[1].FrameReactID != "" || page[1].FrameRevision != 0 {
		t.Fatalf("message 2 = %+v", page[1])
	}
}
