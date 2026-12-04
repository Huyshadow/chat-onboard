package postgres

import (
	"context"
	"fmt"
	"testing"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/testenv"
)

// pgFixture sets up members and messages with the same SQL and Append the app uses.
type pgFixture struct {
	t testing.TB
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

// Recall sends a real recall, blanking the original message row.
func (f pgFixture) Recall(conv, seq int64) {
	f.append(chat.NewMessage{ConvID: conv, ServerID: f.maxSeq(conv) + 1, SenderUser: "alice", SenderDevice: "phone",
		ClientMsgID: fmt.Sprintf("r-%d-%d", conv, seq), Kind: "recall", RefSeq: seq})
}

// Delivered drops conv's outbox rows, as a finished fan-out does.
func (f pgFixture) Delivered(conv int64) {
	f.exec(`DELETE FROM outbox WHERE conv_id = $1`, conv)
}

func openFrames(t testing.TB) (*Frames, pgFixture) {
	t.Helper()
	p, err := Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	return NewFrames(p), pgFixture{t: t, p: p}
}
