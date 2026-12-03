package chat

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

func TestReactionPullPageFitsWireBudget(t *testing.T) {
	full := proto.ReactPullResponse{
		Status:   proto.ReactPullOK,
		SyncedAt: time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC),
		Chats:    []proto.PulledChat{{Conv: 1}},
	}
	for id := int64(1); id <= 200; id++ {
		full.Chats[0].Msgs = append(full.Chats[0].Msgs, proto.PulledMsg{
			Msg: id, Rev: 1, Counts: map[string]int{strings.Repeat("界", 8): 1}, Mine: []string{},
		})
	}
	var after int64
	for after < 200 {
		remaining := full
		remaining.Chats = []proto.PulledChat{{Conv: 1, Msgs: full.Chats[0].Msgs[after:]}}
		body, oversized := encodeReactPullPage(remaining, 4096)
		if oversized || len(body) > 4096 {
			t.Fatalf("unexpected wire page size %d (oversized %t)", len(body), oversized)
		}
		var page proto.ReactPullResponse
		if err := json.Unmarshal(body, &page); err != nil {
			t.Fatal(err)
		}
		for _, msg := range page.Chats[0].Msgs {
			after++
			if msg.Msg != after {
				t.Fatalf("message %d, expected %d", msg.Msg, after)
			}
		}
		next := page.Chats[0].NextAfter
		if (after < 200 && next != after) || (after == 200 && next != 0) {
			t.Fatalf("cursor %d after message %d", next, after)
		}
	}
}

func TestReactionPullPageStreamsOneOversizedState(t *testing.T) {
	full := proto.ReactPullResponse{Status: proto.ReactPullOK, Chats: []proto.PulledChat{{Conv: 1, Msgs: []proto.PulledMsg{
		{Msg: 1, Rev: 1, Mine: []string{strings.Repeat("x", 5_000)}},
		{Msg: 2, Rev: 1},
	}}}}
	body, oversized := encodeReactPullPage(full, 4096)
	if !oversized {
		t.Fatal("single oversized state needs the streaming relay")
	}
	var page proto.ReactPullResponse
	if err := json.Unmarshal(body, &page); err != nil {
		t.Fatal(err)
	}
	if c := page.Chats[0]; len(c.Msgs) != 1 || c.Msgs[0].Msg != 1 || c.NextAfter != 1 {
		t.Fatalf("oversized page: %+v", c)
	}
}
