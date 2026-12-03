package main

import (
	"bytes"
	"context"
	"strconv"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// TestEventsPrintsConvEvents: `chat events <conv>` lists the chat's messages and react ops in time
// order from the conv_events view, --limit keeps the newest n, and a bad conversation id is refused.
func TestEventsPrintsConvEvents(t *testing.T) {
	ctx := context.Background()
	pg := testenv.PGURL(t)
	st, err := postgres.Open(ctx, pg)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, _, err := postgres.NewMessages(st).Append(ctx, chat.NewMessage{ConvID: 1, ServerID: 1, Epoch: 1,
		Partition: conversation.PartitionOf(1), SenderUser: "alice", SenderDevice: "phone", ClientMsgID: "ev-m1", Body: "hi"}); err != nil {
		t.Fatal(err)
	}
	conn, err := pgx.Connect(ctx, pg)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	var logID int64
	if err := conn.QueryRow(ctx, `INSERT INTO react_ops (user_id, device_id, client_react_id, conv_id, server_id, react_key, op, status, count)
	                              VALUES ('alice', 'phone', 'ev-r1', 1, 1, 'heart', 'add', 'ok', 1) RETURNING id`).Scan(&logID); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, `INSERT INTO react_ops (user_id, device_id, client_react_id, conv_id, server_id, react_key, op, status, code)
	                             VALUES ('alice', 'phone', 'ev-r2', 1, 9, 'heart', 'add', 'rejected', 'unknown_message')`); err != nil {
		t.Fatal(err)
	}

	var out bytes.Buffer
	if err := events(ctx, st, []string{"1"}, &out); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 3 || !strings.Contains(lines[0], "message") || !strings.Contains(lines[0], "ev-m1") ||
		!strings.Contains(lines[1], "react") || !strings.Contains(lines[1], "id "+strconv.FormatInt(logID, 10)+"  ok") ||
		!strings.Contains(lines[2], "rejected") || !strings.Contains(lines[2], "unknown_message") {
		t.Fatalf("chat events 1 =\n%s", out.String())
	}

	out.Reset()
	if err := events(ctx, st, []string{"1", "--limit", "1"}, &out); err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(out.String()); strings.Count(got, "\n") != 0 || !strings.Contains(got, "ev-r2") {
		t.Fatalf("chat events 1 --limit 1 = %q, want only the newest row (ev-r2)", got)
	}

	for _, bad := range [][]string{{}, {"x"}, {"1", "--limit", "0"}, {"0"}} {
		if err := events(ctx, st, bad, &out); err == nil {
			t.Errorf("events(%v) succeeded, want a usage error", bad)
		}
	}
}
