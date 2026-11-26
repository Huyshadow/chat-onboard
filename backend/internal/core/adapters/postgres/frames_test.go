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
	"github.com/jackc/pgx/v5"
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
	if err := f.p.pgx.QueryRow(context.Background(), `SELECT COALESCE(max(server_id), 0) FROM messages WHERE conv_id = $1`, conv).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

func (f pgFixture) AddMessage(conv, seq int64) {
	f.append(chat.NewMessage{ConvID: conv, ServerID: seq, SenderUser: "alice", SenderDevice: "phone",
		ClientMsgID: fmt.Sprintf("m-%d-%d", conv, seq), Body: "hi"})
}

// Recall sends a real recall, so blankRecalled is what clears the reacts.
func (f pgFixture) Recall(conv, seq int64) {
	f.append(chat.NewMessage{ConvID: conv, ServerID: f.maxSeq(conv) + 1, SenderUser: "alice", SenderDevice: "phone",
		ClientMsgID: fmt.Sprintf("r-%d-%d", conv, seq), Kind: "recall", RefSeq: seq})
}

// Delivered drops conv's outbox rows, as a finished fan-out does.
func (f pgFixture) Delivered(conv int64) {
	f.exec(`DELETE FROM outbox WHERE conv_id = $1`, conv)
}

func (f pgFixture) Counts(ctx context.Context, conv, seq int64) ([]string, int64, error) {
	var rev int64
	if err := f.p.pgx.QueryRow(ctx, `SELECT COALESCE((SELECT reaction_revision FROM messages WHERE conv_id = $1 AND server_id = $2), 0)`,
		conv, seq).Scan(&rev); err != nil {
		return nil, 0, err
	}
	rows, err := f.p.pgx.Query(ctx, `SELECT user_id || ' ' || react_key || '=' || count FROM message_reactions
		WHERE conv_id = $1 AND message_seq = $2 ORDER BY 1`, conv, seq)
	if err != nil {
		return nil, 0, err
	}
	out, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if out == nil {
		out = []string{}
	}
	return out, rev, err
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
// taps-at-once rounds (the row lock, not a mutex, decides them here).
func TestFramesStoreContract(t *testing.T) {
	appreaction.RunStoreContract(t, func(t *testing.T) (appreaction.FrameStore, appreaction.StoreFixture) {
		return openFrames(t)
	})
}

func setupReacted(t *testing.T) (*appreaction.Service, *Frames, pgFixture) {
	t.Helper()
	store, fx := openFrames(t)
	for _, u := range []string{"alice", "bob"} {
		fx.AddMember(1, u)
	}
	fx.AddMessage(1, 1)
	s := appreaction.NewService(appreaction.Deps{Store: store})
	if d, err := s.Apply(context.Background(), reaction.Actor{User: "alice", Device: "phone"},
		reaction.ReactOp{Kind: reaction.OpAdd, OpID: "o1", Conv: 1, Seq: 1, ReactID: appreaction.ReactLike, Delta: 2}); err != nil || d.Code != reaction.Applied {
		t.Fatalf("add = %+v, %v", d, err)
	}
	return s, store, fx
}

// TestReactRowAndRecall: the count lives in message_reactions, the revision on the message; a
// recall deletes the rows and keeps the revision.
func TestReactRowAndRecall(t *testing.T) {
	_, _, fx := setupReacted(t)
	ctx := context.Background()
	got, rev, err := fx.Counts(ctx, 1, 1)
	if err != nil || len(got) != 1 || got[0] != "alice like=2" || rev != 1 {
		t.Fatalf("counts = %v rev %d err %v", got, rev, err)
	}
	fx.Recall(1, 1)
	got, rev, err = fx.Counts(ctx, 1, 1)
	if err != nil || len(got) != 0 || rev != 1 {
		t.Fatalf("after recall: %v revision %d (err %v), want none and 1", got, rev, err)
	}
}

// TestReactEventGoesThroughTheOutbox: the event commits with an outbox row; the sweeper hands it to
// fan-out as an event (not as the message it is about) with the absolute count, and deletes the row.
func TestReactEventGoesThroughTheOutbox(t *testing.T) {
	_, store, _ := setupReacted(t)
	ctx := context.Background()
	// Message 1's own row and the react event's row.
	var got []appdelivery.Outboxed
	time.Sleep(10 * time.Millisecond)
	n, err := store.p.ClaimOutbox(ctx, 0, 10, func(o appdelivery.Outboxed) error {
		got = append(got, o)
		return nil
	})
	if err != nil || n != 2 || len(got) != 2 {
		t.Fatalf("ClaimStale = %d, %v, %+v", n, err, got)
	}
	if got[0].Event != nil || got[0].Msg.ServerID != 1 || got[0].Msg.EventSeq != 1 {
		t.Fatalf("first row = %+v, want message 1 (event 1)", got[0])
	}
	ev := got[1].Event
	if ev == nil || ev.Kind != reaction.EventReactionAdded || ev.EventSeq != 2 || ev.MessageSeq != 1 || ev.OpID != "o1" ||
		ev.ReactID != appreaction.ReactLike || ev.ReactKey != "like" || ev.Count != 2 || ev.Delta != 2 || ev.Revision != 1 ||
		ev.ActorUser != "alice" || ev.ActorDevice != "phone" {
		t.Fatalf("second row = %+v, want the react event", got[1])
	}
	var left int
	store.p.pgx.QueryRow(ctx, `SELECT count(*) FROM outbox`).Scan(&left)
	if left != 0 {
		t.Fatalf("%d outbox rows left", left)
	}
}

// TestHistoryCarriesReactsAndEventSeq: a SYNC page tells a client that missed the events every
// member's count on each message, the revision, and which event created it.
func TestHistoryCarriesReactsAndEventSeq(t *testing.T) {
	s, store, fx := setupReacted(t)
	if d, err := s.Apply(context.Background(), reaction.Actor{User: "bob", Device: "laptop"},
		reaction.ReactOp{Kind: reaction.OpAdd, OpID: "b1", Conv: 1, Seq: 1, ReactID: appreaction.ReactHeart, Delta: 1}); err != nil || d.Code != reaction.Applied {
		t.Fatalf("bob add = %+v, %v", d, err)
	}
	fx.AddMessage(1, 2)
	page, err := NewMessages(store.p).Range(context.Background(), 1, 0, 10)
	if err != nil || len(page) != 2 {
		t.Fatalf("Range = %+v, %v", page, err)
	}
	want := []chat.Reaction{{User: "alice", ReactKey: "like", Count: 2}, {User: "bob", ReactKey: "heart", Count: 1}}
	if page[0].EventSeq != 1 || page[0].ReactionRevision != 2 || fmt.Sprint(page[0].Reactions) != fmt.Sprint(want) {
		t.Fatalf("message 1 = %+v", page[0])
	}
	if page[1].EventSeq != 4 || len(page[1].Reactions) != 0 || page[1].ReactionRevision != 0 {
		t.Fatalf("message 2 = %+v", page[1])
	}
}
