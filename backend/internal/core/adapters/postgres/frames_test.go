package postgres

import (
	"context"
	"fmt"
	"testing"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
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

// likeReactID is the seeded 'like' react.
const likeReactID = "00000000-0000-7000-8000-000000000001"

// TestReactRowAndRecall: the count lives in message_reactions, the revision on the message; a
// recall deletes the rows and keeps the revision.
func TestReactRowAndRecall(t *testing.T) {
	_, fx := openFrames(t)
	for _, u := range []string{"alice", "bob"} {
		fx.AddMember(1, u)
	}
	fx.AddMessage(1, 1)
	ctx := context.Background()
	fx.exec(`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count) VALUES (1, 1, 'alice', 'like', $1, 2)`, likeReactID)
	fx.exec(`UPDATE messages SET reaction_revision = 1 WHERE conv_id = 1 AND server_id = 1`)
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

// TestHistoryCarriesReacts: a history page tells a client that missed the updates every member's
// count on each message and the revision (F8).
func TestHistoryCarriesReacts(t *testing.T) {
	store, fx := openFrames(t)
	for _, u := range []string{"alice", "bob"} {
		fx.AddMember(1, u)
	}
	fx.AddMessage(1, 1)
	fx.AddMessage(1, 2)
	fx.exec(`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count) VALUES
	         (1, 1, 'alice', 'like', $1, 2), (1, 1, 'bob', 'heart', '00000000-0000-7000-8000-000000000002', 1)`, likeReactID)
	fx.exec(`UPDATE messages SET reaction_revision = 2 WHERE conv_id = 1 AND server_id = 1`)
	page, err := NewMessages(store.p).Range(context.Background(), 1, 0, 10)
	if err != nil || len(page) != 2 {
		t.Fatalf("Range = %+v, %v", page, err)
	}
	want := []chat.Reaction{{User: "alice", ReactKey: "like", Count: 2}, {User: "bob", ReactKey: "heart", Count: 1}}
	if page[0].ReactionRevision != 2 || fmt.Sprint(page[0].Reactions) != fmt.Sprint(want) {
		t.Fatalf("message 1 = %+v", page[0])
	}
	if len(page[1].Reactions) != 0 || page[1].ReactionRevision != 0 {
		t.Fatalf("message 2 = %+v", page[1])
	}
}
