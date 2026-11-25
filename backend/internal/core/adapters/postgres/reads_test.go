package postgres

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
)

// TestSendersIn (decision 16): the people a receipt for (from, to] concerns are the distinct
// senders of normal messages there, minus the reader. A recall row adds nobody; a recalled
// original keeps kind 'msg', so its sender still counts.
func TestSendersIn(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	in2 := func(user, id string) chat.NewMessage {
		return chat.NewMessage{ConvID: 2, SenderUser: user, SenderDevice: "pc", ClientMsgID: id, Body: "x"}
	}
	carolRecalls4 := in2("carol", "r-5")
	carolRecalls4.Body, carolRecalls4.Kind, carolRecalls4.RefServerID = "", proto.KindRecall, 4
	for i, m := range []chat.NewMessage{in2("alice", "1"), in2("bob", "2"), in2("alice", "3"),
		in2("carol", "4"), carolRecalls4} {
		if _, _, err := st.Save(ctx, m, int64(i+1), nil); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range []struct {
		from, to int64
		except   string
		want     string
	}{
		{0, 5, "carol", "alice,bob"},
		{2, 5, "bob", "alice,carol"}, // message 4 was recalled but is still carol's 'msg'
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

// TestUnreadCounts: unread = the other members' messages after my read id, capped at 100, for every
// sidebar chat in one query (Snowflake ids are sparse, so last - read means nothing).
func TestUnreadCounts(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	for i := int64(1); i <= 5; i++ {
		m := chat.NewMessage{ConvID: 1, SenderUser: "bob", SenderDevice: "pc", ClientMsgID: fmt.Sprint("u", i), Body: "x"}
		if _, _, err := st.Save(ctx, m, 1000*i, nil); err != nil {
			t.Fatal(err)
		}
	}
	save(t, st, msg("mine"), 6000) // alice's own message never counts
	for i := 0; i < 120; i++ {
		m := chat.NewMessage{ConvID: 2, SenderUser: "carol", SenderDevice: "pc", ClientMsgID: fmt.Sprint("c", i), Body: "x"}
		if _, _, err := st.Save(ctx, m, int64(10_000+i), nil); err != nil {
			t.Fatal(err)
		}
	}
	got, err := st.UnreadCounts(ctx, "alice", []chat.InboxItem{{ConvID: 1, ReadID: 2000}, {ConvID: 2, ReadID: 0}, {ConvID: 3}})
	if err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(got) != "[3 100 0]" {
		t.Fatalf("unread = %v, want [3 100 0] (after read 2000; capped at 100; empty chat)", got)
	}
}
