package postgres

import (
	"context"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// fixture is one test's pool on a freshly reset database plus the Conversation Log over it, so a
// test reads like the store test it came from: st.Save, st.History.
type fixture struct {
	*Pool
	*Messages
}

// open gives each test a Pool on a freshly reset database.
func open(t *testing.T) fixture {
	t.Helper()
	pool, err := Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return fixture{Pool: pool, Messages: NewMessages(pool)}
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

// save stores m with server_id id and no fan-out tasks, failing the test on error.
func save(t *testing.T, st fixture, m chat.NewMessage, id int64) chat.Message {
	t.Helper()
	out, _, err := st.Save(context.Background(), m, id, nil)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// must fails the test on error.
func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// exec runs one SQL statement on the test database without resetting it.
func exec(t *testing.T, sql string) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, sql); err != nil {
		t.Fatal(err)
	}
}
