//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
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

func inbox(t *testing.T, w *wire) map[int64]proto.InboxItem {
	t.Helper()
	if err := proto.WriteFrame(w.conn, proto.Inbox, struct{}{}); err != nil {
		t.Fatal(err)
	}
	var res proto.InboxResultMsg
	if err := json.Unmarshal(w.readType(proto.InboxResult, 10*time.Second), &res); err != nil {
		t.Fatal(err)
	}
	out := map[int64]proto.InboxItem{}
	for _, it := range res.Items {
		out[it.ConvID] = it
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
	var got proto.Message
	if err := json.Unmarshal(erin.readType(proto.Deliver, 10*time.Second), &got); err != nil || got.Body != text || got.ConvID != direct.ConvID {
		t.Fatalf("erin got %+v (%v), want %q in conv %d", got, err, text, direct.ConvID)
	}
	if it, ok := inbox(t, erin)[direct.ConvID]; !ok || it.LastSeq != 1 {
		t.Fatalf("erin's inbox lacks the new chat: %+v", it)
	}

	// A group: three people, a title, and a member who connects after the first message reads it.
	group := mustCreate(t, d.AccessToken, http.StatusCreated, map[string]any{"kind": "group", "title": "Trip", "members": []string{"erin", "finn"}})
	dina.send(group.ConvID, "e2e-newchat-2", "who is driving?")
	finn := open(t, 1, "finn", "pc", f.AccessToken)
	if err := proto.WriteFrame(finn.conn, proto.Sync, proto.SyncMsg{ConvID: group.ConvID, FromSeq: 0}); err != nil {
		t.Fatal(err)
	}
	var page proto.SyncResultMsg
	if err := json.Unmarshal(finn.readType(proto.SyncResult, 10*time.Second), &page); err != nil || len(page.Messages) != 1 || page.Messages[0].Body != "who is driving?" {
		t.Fatalf("finn's SYNC = %+v (%v), want the group's first message", page.Messages, err)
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
