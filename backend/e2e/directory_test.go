//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// dirCall is authCall for the directory: any method, a bearer, an optional JSON body.
func dirCall(t *testing.T, method, path, bearer string, body any) (int, []byte) {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		json.NewEncoder(&buf).Encode(body)
	}
	req, _ := http.NewRequest(method, "http://"+authAddr+path, &buf)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+bearer)
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out bytes.Buffer
	out.ReadFrom(resp.Body)
	return resp.StatusCode, out.Bytes()
}

type createdConv struct {
	ConvID  int64  `json:"conv_id"`
	Kind    string `json:"kind"`
	Title   string `json:"title"`
	Created bool   `json:"created"`
}

func mustCreate(t *testing.T, access string, status int, body map[string]any) createdConv {
	t.Helper()
	code, raw := dirCall(t, http.MethodPost, "/conversations", access, body)
	if code != status {
		t.Fatalf("POST /conversations %v = %d %s, want %d", body, code, raw, status)
	}
	var c createdConv
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	return c
}

// heads is the conversation list a new device gets (v5): getDifference from pts 0 answers the
// too_far snapshot, one head per active conversation.
func heads(t *testing.T, token string) map[int64]proto.ConvHead {
	t.Helper()
	var res proto.DifferenceResult
	getCore(t, "/difference?pts=0", token, &res)
	if res.TooFar == nil {
		t.Fatalf("getDifference(0) = %+v, want the too_far snapshot", res)
	}
	out := map[int64]proto.ConvHead{}
	for _, h := range res.TooFar.Convs {
		out[h.ConvID] = h
	}
	return out
}

// TestNewChatFlow is "New chat" against real processes: find a person, start a direct chat and a
// group over HTTP with the access token, then chat in them over the CS. A brand-new conversation
// must work without a restart anywhere: the CS authorizes the first SEND and delivers it live to a
// member who is connected, and a member who joins the wire later reads it from the database.
func TestNewChatFlow(t *testing.T) {
	c := newCluster(t)
	c.upAuth()
	pwD, pwE, pwF := newPassword(t), newPassword(t), newPassword(t)
	addUser(t, "dina", pwD)
	addUser(t, "erin", pwE)
	addUser(t, "finn", pwF)
	d := login(t, "dina", pwD, "pc")
	e := login(t, "erin", pwE, "pc")
	f := login(t, "finn", pwF, "pc")

	// Search: ranked, never the caller, with the count of everything that matched.
	code, raw := dirCall(t, http.MethodGet, "/users/search?q=er", d.AccessToken, nil)
	var found struct {
		Users []struct {
			ID string `json:"id"`
		} `json:"users"`
		Total int `json:"total"`
	}
	if err := json.Unmarshal(raw, &found); err != nil || code != http.StatusOK {
		t.Fatalf("search = %d %s (%v)", code, raw, err)
	}
	hit := false
	for _, u := range found.Users {
		if u.ID == "dina" {
			t.Fatalf("search offered the caller: %s", raw)
		}
		hit = hit || u.ID == "erin"
	}
	if !hit || found.Total < 1 {
		t.Fatalf("search for er = %s, want erin among the hits", raw)
	}
	if code, raw := dirCall(t, http.MethodGet, "/users/search?q=e", d.AccessToken, nil); code != http.StatusBadRequest {
		t.Fatalf("one-letter search = %d %s, want 400", code, raw)
	}

	// A direct chat is one per pair, whoever presses the button.
	direct := mustCreate(t, d.AccessToken, http.StatusCreated, map[string]any{"kind": "direct", "members": []string{"erin"}})
	again := mustCreate(t, e.AccessToken, http.StatusOK, map[string]any{"kind": "direct", "members": []string{"dina"}})
	if again.Created || again.ConvID != direct.ConvID {
		t.Fatalf("erin's create = %+v, want dina's %d reopened", again, direct.ConvID)
	}

	// Chat in it, on a CS that never heard of the conversation before.
	dina := open(t, 1, "dina", "pc", d.AccessToken)
	erin := open(t, 2, "erin", "pc", e.AccessToken)
	const text = "first message in a new chat"
	dina.send(direct.ConvID, "e2e-newchat-1", text)
	if got := erin.pushed(10 * time.Second); got.Body != text || got.ConvID != direct.ConvID {
		t.Fatalf("erin got %+v, want %q in conv %d", got, text, direct.ConvID)
	}
	if h, ok := heads(t, e.AccessToken)[direct.ConvID]; !ok || h.LastServerID != 1 {
		t.Fatalf("erin's conversation list lacks the new chat: %+v", h)
	}

	// A group: three people, a title, and a member who connects after the first message reads it.
	group := mustCreate(t, d.AccessToken, http.StatusCreated, map[string]any{"kind": "group", "title": "Trip", "members": []string{"erin", "finn"}})
	dina.send(group.ConvID, "e2e-newchat-2", "who is driving?")
	finn := open(t, 1, "finn", "pc", f.AccessToken)
	var page proto.HistoryResult
	getCore(t, fmt.Sprintf("/history?conv_id=%d", group.ConvID), f.AccessToken, &page)
	if len(page.Messages) != 1 || page.Messages[0].Body != "who is driving?" {
		t.Fatalf("finn's history = %+v, want the group's first message", page.Messages)
	}

	// Someone outside it cannot write to the direct chat.
	if err := proto.WriteFrame(finn.conn, proto.Send, proto.SendMsg{ConvID: direct.ConvID, ClientMsgID: "e2e-newchat-3", Body: "let me in"}); err != nil {
		t.Fatal(err)
	}
	if code := errorCode(finn.readType(proto.Error, 10*time.Second)); code == "" {
		t.Fatal("finn's SEND into a chat he is not in got no error")
	}

	// The list names each one for its reader: the peer for a direct chat, the title for a group.
	code, raw = dirCall(t, http.MethodGet, "/conversations", e.AccessToken, nil)
	var list struct {
		Conversations []struct {
			ConvID int64   `json:"conv_id"`
			Title  *string `json:"title"`
		} `json:"conversations"`
	}
	if err := json.Unmarshal(raw, &list); err != nil || code != http.StatusOK {
		t.Fatalf("list = %d %s (%v)", code, raw, err)
	}
	titles := map[int64]string{}
	for _, c := range list.Conversations {
		if c.Title != nil {
			titles[c.ConvID] = *c.Title
		}
	}
	if titles[direct.ConvID] != "dina" || titles[group.ConvID] != "Trip" {
		t.Fatalf("erin's titles = %v, want dina for %d and Trip for %d", titles, direct.ConvID, group.ConvID)
	}
}
