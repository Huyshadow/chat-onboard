package chat

import (
	"encoding/json"
	"sort"

	"github.com/huydang/backend/internal/contract/proto"
)

// encodeReactPullPage returns the longest prefix that fits on the wire, including its
// envelope and continuation. An omitted chat was deferred to the next request. A
// single indivisible state may use the streaming relay so its counts and who stay atomic.
func encodeReactPullPage(full proto.ReactPullResponse, maxBytes int) ([]byte, bool) {
	page := full
	page.Chats = make([]proto.PulledChat, 0, len(full.Chats))
	encode := func() []byte {
		body, _ := json.Marshal(page) // The response contains only JSON primitives and server clock values.
		return body
	}
	body := encode()
	for _, chat := range full.Chats {
		i := len(page.Chats)
		page.Chats = append(page.Chats, chat)
		if candidate := encode(); len(candidate) <= maxBytes {
			body = candidate
			continue
		}

		prefix := func(n int) []byte {
			page.Chats[i].Msgs = chat.Msgs[:n]
			page.Chats[i].NextAfter = 0
			if n < len(chat.Msgs) {
				page.Chats[i].NextAfter = chat.Msgs[n-1].Msg
			}
			return encode()
		}
		n := sort.Search(max(0, len(chat.Msgs)-1), func(j int) bool {
			return len(prefix(j+1)) > maxBytes
		})
		if n > 0 {
			return prefix(n), false
		}
		if i > 0 {
			return body, false
		}
		if len(chat.Msgs) > 0 {
			return prefix(1), true
		}
		return encode(), true
	}
	return body, false
}
