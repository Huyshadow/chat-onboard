package chat_test

import (
	"bytes"
	"context"
	"encoding/json"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	"net/http"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
)

// postErr is post for a request that must fail: it returns the status and the ERROR body.
func postErr(t *testing.T, base, path, user, device string, in any) (int, proto.ErrorMsg) {
	t.Helper()
	body, _ := json.Marshal(in)
	req, _ := http.NewRequest(http.MethodPost, base+path, bytes.NewReader(body))
	req.Header.Set(httpchat.HeaderUser, user)
	req.Header.Set(httpchat.HeaderDevice, device)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var e proto.ErrorMsg
	json.NewDecoder(resp.Body).Decode(&e)
	return resp.StatusCode, e
}

// recallOf is a recall of ref (in conv 1).
func recallOf(id string, ref int64) proto.SendItem {
	return proto.SendItem{ClientMsgID: id, Kind: proto.KindRecall, RefSeq: ref}
}

// TestRecallOverHTTP: a recall is ACKed with its own seq, a SYNC shows the blanked original and
// the event, and refusals are 409 not_allowed carrying the client_msg_id.
func TestRecallOverHTTP(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	postSend(t, srv.URL, "alice", "phone", 1, proto.SendItem{ClientMsgID: "a-1", Body: "oops"}, nil)
	postSend(t, srv.URL, "bob", "pc", 1, proto.SendItem{ClientMsgID: "b-1", Body: "hi"}, nil)

	var ack proto.AckItem
	if code := postSend(t, srv.URL, "alice", "phone", 1, recallOf("r-1", 1), &ack); code != http.StatusOK || ack.ServerID != 3 {
		t.Fatalf("recall: status %d ack %+v, want 200 seq 3", code, ack)
	}
	_, page := e.history(t, "bob", 1)
	if len(page.Messages) != 3 || !page.Messages[0].Recalled || page.Messages[0].Body != "" ||
		page.Messages[2].Kind != proto.KindRecall || page.Messages[2].RefSeq != 1 {
		t.Fatalf("sync = %+v, want blank original, bob's msg, recall event", page.Messages)
	}
	if code, er := postSendErr(t, srv.URL, "alice", "phone", 1, recallOf("r-2", 2), nil); code != http.StatusConflict ||
		er.Code != proto.CodeNotAllowed || er.Ref != "r-2" {
		t.Fatalf("recalling bob's msg: %d %+v, want 409 not_allowed ref r-2", code, er)
	}
}

// TestRecallMalformed: shapes that are wrong before any rule applies are 400 bad_request.
func TestRecallMalformed(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	bad := []proto.SendItem{
		{ClientMsgID: "m-1", Kind: proto.KindRecall},                       // no ref_seq
		{ClientMsgID: "m-2", Kind: proto.KindRecall, RefSeq: 1, Body: "x"}, // text on a recall
		{ClientMsgID: "m-3", Kind: "edit", RefSeq: 1},                      // unknown kind
		{ClientMsgID: "m-4", Body: "hi", RefSeq: 1},                        // ref_seq without kind
	}
	for _, m := range bad {
		if code, _ := postSendErr(t, srv.URL, "alice", "phone", 1, m, nil); code != http.StatusBadRequest {
			t.Errorf("%+v: status %d, want 400", m, code)
		}
	}
}

// TestRecallForwardedKeepsNotAllowed (Review Focus #1): core-2 doesn't own the partition and
// forwards. The owner's not_allowed must come back as not_allowed: a "retry" would make the
// client resend a hopeless recall forever, a "bad_request" would mislabel it.
func TestRecallForwardedKeepsNotAllowed(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	_, leases1 := e.startCore(t, "core-1")
	srv2, leases2 := e.startCore(t, "core-2")
	leases1.Tick(ctx)
	leases2.Tick(ctx)
	postSend(t, srv2.URL, "alice", "phone", 1, proto.SendItem{ClientMsgID: "a-1", Body: "hi"}, nil)

	if code, er := postSendErr(t, srv2.URL, "bob", "pc", 1,
		proto.SendItem{ClientMsgID: "r-1", Kind: proto.KindRecall, RefSeq: 1}, nil); code != http.StatusConflict ||
		er.Code != proto.CodeNotAllowed || er.Ref != "r-1" {
		t.Fatalf("forwarded refusal: %d %+v, want 409 not_allowed ref r-1", code, er)
	}
}
