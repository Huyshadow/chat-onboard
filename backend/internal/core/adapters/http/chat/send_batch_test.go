package chat_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/domain/conversation"
)

// textItems builds SEND_BATCH items with the given client ids.
func textItems(ids ...string) []proto.SendItem {
	out := make([]proto.SendItem, len(ids))
	for i, id := range ids {
		out[i] = proto.SendItem{ClientMsgID: id, Body: "hi " + id}
	}
	return out
}

// TestSendBatchAcksEachItem: POST /send_batch saves the batch and answers one item per message
// with contiguous server_ids and alice's own pts; resending the same batch (ACK lost) answers
// every item dup with the same server_id and pts.
func TestSendBatchAcksEachItem(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	in := proto.SendBatchMsg{ConvID: 1, Items: textItems("b-1", "b-2", "b-3")}
	var first, again proto.AckBatchMsg
	if code := post(t, srv.URL, "/send_batch", "alice", "phone", in, &first); code != http.StatusOK {
		t.Fatalf("status = %d", code)
	}
	if first.ConvID != 1 || first.Status != "" || len(first.Items) != 3 {
		t.Fatalf("ack = %+v, want 3 items", first)
	}
	for i, it := range first.Items {
		n := int64(i + 1)
		if it.ClientMsgID != fmt.Sprint("b-", n) || it.Status != proto.AckOK || it.ServerID != n || it.Pts != n || it.PtsCount != 1 || it.ServerMsgID == "" {
			t.Fatalf("item %d = %+v, want ok at server_id %d, pts %d", i, it, n, n)
		}
	}
	post(t, srv.URL, "/send_batch", "alice", "phone", in, &again)
	for i, it := range again.Items {
		if it.Status != proto.AckDup || it.ServerID != first.Items[i].ServerID || it.Pts != first.Items[i].Pts || it.ServerMsgID != first.Items[i].ServerMsgID {
			t.Fatalf("resent item %d = %+v, want dup of %+v", i, it, first.Items[i])
		}
	}
}

// TestSendBatchTooBig (spec §6.1): 13 items, or items over 64 KB, are refused whole with 400
// bad_request, and nothing is saved.
func TestSendBatchTooBig(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	ids := make([]string, proto.MaxBatchMsgs+1)
	for i := range ids {
		ids[i] = fmt.Sprint("big-", i)
	}
	sealed := make([]proto.SendItem, 9) // 9 × 8 KB of ciphertext (base64: ~11 KB each) > 64 KB
	for i := range sealed {
		sealed[i] = proto.SendItem{ClientMsgID: fmt.Sprint("sealed-", i), Sealed: []byte(strings.Repeat("x", 8<<10))}
	}
	for name, in := range map[string]proto.SendBatchMsg{
		"13 items":    {ConvID: 1, Items: textItems(ids...)},
		"over 64 KB":  {ConvID: 1, Items: sealed},
		"empty batch": {ConvID: 1},
	} {
		if code := post(t, srv.URL, "/send_batch", "alice", "phone", in, nil); code != http.StatusBadRequest {
			t.Fatalf("%s: status %d, want 400", name, code)
		}
	}
	if n, err := postgres.NewMessages(e.st).MaxSeq(ctx, 1); err != nil || n != 0 {
		t.Fatalf("conv 1 head = %d (%v) after refused batches, want 0: nothing saved", n, err)
	}
}

// TestSendBatchForwardsToOwner: core-1 owns every partition. A batch that lands on core-2 is
// forwarded to core-1 once and answered with core-1's verdicts, so the server_ids still come from
// the single owner.
func TestSendBatchForwardsToOwner(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	_, leases1 := e.startCore(t, "core-1")
	srv2, leases2 := e.startCore(t, "core-2")
	leases1.Tick(ctx)
	leases2.Tick(ctx)

	var ack proto.AckBatchMsg
	if code := post(t, srv2.URL, "/send_batch", "alice", "phone", proto.SendBatchMsg{ConvID: 1, Items: textItems("f-1", "f-2")}, &ack); code != http.StatusOK {
		t.Fatalf("status = %d", code)
	}
	if len(ack.Items) != 2 || ack.Items[0].ServerID != 1 || ack.Items[1].ServerID != 2 || ack.Items[1].Status != proto.AckOK {
		t.Fatalf("ack = %+v, want server_ids 1, 2 from the owner", ack)
	}
	if _, owns := leases2.Epoch(conversation.PartitionOf(1)); owns {
		t.Fatal("core-2 should not own the partition")
	}
	// A request already forwarded once that lands on a non-owner is answered retry, never
	// forwarded again.
	var again proto.AckBatchMsg
	code := postHeader(t, srv2.URL, "/send_batch", "alice", "phone", proto.HeaderForwarded, "core-x",
		proto.SendBatchMsg{ConvID: 1, Items: textItems("f-3")}, &again)
	if code != http.StatusOK || again.Status != proto.BatchRetry || len(again.Items) != 0 {
		t.Fatalf("second hop = %d %+v, want 200 with status retry", code, again)
	}
}

// postHeader is post with one extra request header.
func postHeader(t *testing.T, base, path, user, device, key, value string, in, out any) int {
	t.Helper()
	body, _ := json.Marshal(in)
	req, _ := http.NewRequest(http.MethodPost, base+path, bytes.NewReader(body))
	req.Header.Set(httpchat.HeaderUser, user)
	req.Header.Set(httpchat.HeaderDevice, device)
	req.Header.Set(key, value)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if out != nil && resp.StatusCode < 300 {
		json.NewDecoder(resp.Body).Decode(out)
	}
	return resp.StatusCode
}

// sendStatus is the HTTP status the pre-v6 one-message POST /send gave each outcome. The tests
// written against /send keep their assertions through postSend: a v6 verdict is an item of a 200
// ACK_BATCH, and this table names the same outcome the way those tests did.
var sendStatus = map[string]int{
	proto.CodeForbidden: http.StatusForbidden, proto.CodeUserDisabled: http.StatusForbidden,
	proto.CodeDeviceRevoked: http.StatusForbidden, proto.CodeNotAllowed: http.StatusConflict,
	proto.CodeBadRequest: http.StatusBadRequest, proto.CodeIDReused: http.StatusBadRequest,
	proto.CodeAttachmentUnusable: http.StatusBadRequest,
}

// postSend sends one message to conv as a SEND_BATCH of one, fills ack (when not nil) with its
// verdict, and returns the status /send used to give it (sendStatus; 503 for a batch "retry").
func postSend(t *testing.T, base, user, device string, conv int64, it proto.SendItem, ack *proto.AckItem) int {
	t.Helper()
	code, _ := postSendErr(t, base, user, device, conv, it, ack)
	return code
}

// postSendErr is postSend that also returns the refusal's code as an ErrorMsg.
func postSendErr(t *testing.T, base, user, device string, conv int64, it proto.SendItem, ack *proto.AckItem) (int, proto.ErrorMsg) {
	t.Helper()
	var res proto.AckBatchMsg
	code := post(t, base, "/send_batch", user, device, proto.SendBatchMsg{ConvID: conv, Items: []proto.SendItem{it}}, &res)
	switch {
	case code != http.StatusOK:
		return code, proto.ErrorMsg{Code: proto.CodeBadRequest}
	case res.Status == proto.BatchRetry:
		return http.StatusServiceUnavailable, proto.ErrorMsg{Code: proto.CodeRetry}
	case len(res.Items) != 1:
		t.Fatalf("ACK_BATCH %+v, want one item", res)
	}
	if ack != nil {
		*ack = res.Items[0]
	}
	if res.Items[0].Status == proto.AckRejected {
		return sendStatus[res.Items[0].Code], proto.ErrorMsg{Code: res.Items[0].Code, Ref: res.Items[0].ClientMsgID}
	}
	return http.StatusOK, proto.ErrorMsg{}
}
