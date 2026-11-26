//go:build e2e

package e2e

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"testing"
	"time"
)

// Rejected requests must leave the durable log and next sequence untouched. The
// accepted UTF-8 boundary then traverses HTTP, Postgres, Redis and a real CS/CLI.
func TestRejectedRequestsPreserveNextSend(t *testing.T) {
	c := newCluster(t)
	c.up()
	bob := c.cli("bob", "boundary-recipient", []string{"cs-2"})
	post := func(path, user, body string) (int, []byte) {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, coreURL(1)+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		if user != "" {
			req.Header.Set("X-Chat-User", user)
			req.Header.Set("X-Chat-Device", "boundary-sender")
		}
		resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		data, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, data
	}
	sendBody := func(body string) string {
		b, err := json.Marshal(map[string]any{"conv_id": 1, "client_msg_id": "boundary-rejected", "body": body})
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	for _, tc := range []struct {
		name, path, user, body string
		status                 int
		ref                    string
	}{
		{"empty text", "/send", "alice", sendBody(""), 400, "boundary-rejected"},
		{"4001 ASCII bytes", "/send", "alice", sendBody(strings.Repeat("x", 4001)), 400, "boundary-rejected"},
		{"4002 UTF-8 bytes", "/send", "alice", sendBody(strings.Repeat("界", 1334)), 400, "boundary-rejected"},
		{"embedded NUL", "/send", "alice", sendBody("before\x00after"), 400, "boundary-rejected"},
		{"missing identity", "/send", "", sendBody("missing caller"), 400, ""},
		{"malformed JSON", "/send", "alice", `{"conv_id":`, 400, ""},
		{"recall with content", "/send", "alice", `{"conv_id":1,"client_msg_id":"bad-recall","kind":"recall","ref_seq":1,"body":"cannot hide this"}`, 400, "bad-recall"},
		{"negative sync cursor", "/sync", "alice", `{"conv_id":1,"from_seq":-1}`, 400, ""},
		{"negative read cursor", "/read", "alice", `{"conv_id":1,"up_to_seq":-1}`, 400, ""},
		{"negative delivered cursor", "/delivered", "alice", `{"conv_id":1,"up_to_seq":-1}`, 400, ""},
		{"non-member send", "/send", "carol", sendBody("not yours"), 403, "boundary-rejected"},
		{"non-member sync", "/sync", "carol", `{"conv_id":1,"from_seq":0}`, 403, ""},
		{"non-member read", "/read", "carol", `{"conv_id":1,"up_to_seq":1}`, 403, ""},
		{"non-member delivered", "/delivered", "carol", `{"conv_id":1,"up_to_seq":1}`, 403, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status, data := post(tc.path, tc.user, tc.body)
			if status != tc.status {
				t.Fatalf("status=%d body=%s; want %d", status, data, tc.status)
			}
			var reply struct {
				Code string `json:"code"`
				Ref  string `json:"ref"`
			}
			if err := json.Unmarshal(data, &reply); err != nil {
				t.Fatal(err)
			}
			code := "bad_request"
			if tc.status == 403 {
				code = "forbidden"
			}
			if reply.Code != code || reply.Ref != tc.ref {
				t.Fatalf("reply=%+v; want code=%s ref=%q", reply, code, tc.ref)
			}
			if got := queryInts(t, `SELECT count(*) FROM messages WHERE conv_id=1`); got[0] != 0 {
				t.Fatalf("rejected request persisted %d messages", got[0])
			}
		})
	}
	body := strings.Repeat("界", 1333) + "!" // exactly 4000 bytes, fewer than 4000 runes
	payload, _ := json.Marshal(map[string]any{"conv_id": 1, "client_msg_id": "boundary-accepted", "body": body})
	var first struct {
		ServerID    int64  `json:"server_id"`
		ServerMsgID string `json:"server_msg_id"`
	}
	for attempt := 0; attempt < 2; attempt++ {
		status, data := post("/send", "alice", string(payload))
		if status != 200 {
			t.Fatalf("boundary SEND status=%d body=%s", status, data)
		}
		var ack struct {
			ServerID    int64  `json:"server_id"`
			ServerMsgID string `json:"server_msg_id"`
		}
		if err := json.Unmarshal(data, &ack); err != nil {
			t.Fatal(err)
		}
		if ack.ServerID != 1 || ack.ServerMsgID == "" {
			t.Fatalf("ACK=%+v; want first committed seq=1", ack)
		}
		if attempt == 0 {
			first = ack
		} else if ack != first {
			t.Fatalf("duplicate ACK=%+v, original=%+v", ack, first)
		}
	}
	bob.expect(fmt.Sprintf(`\[conv 1 #1\] alice@boundary-sender: %s$`, regexp.QuoteMeta(body)), 10*time.Second)
	bob.never(`\[conv 1 #1\] alice@boundary-sender:`, time.Second)
	if got := queryStrings(t, `SELECT body FROM messages WHERE conv_id=1 ORDER BY server_id`); len(got) != 1 || got[0] != body {
		t.Fatalf("durable bodies=%q; want one exact UTF-8 body", got)
	}
}
