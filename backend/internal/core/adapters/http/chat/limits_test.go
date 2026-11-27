package chat_test

import (
	"bytes"
	"expvar"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	"net/http"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/observability/metrics"
)

// TestBodyTooLarge (audit S2): READ, DELIVERED and SYNC (gone since v5) used to decode their body with no size
// cap, so one client could make the core buffer gigabytes of JSON. A body bigger than a frame
// can never be legitimate; it must be refused with 400, not read to the end.
func TestBodyTooLarge(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	huge := `{"conv_id":1,"pad":"` + strings.Repeat("x", 2<<20) + `"}`
	for _, path := range []string{"/read", "/delivered", "/send_batch"} {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+path, bytes.NewReader([]byte(huge)))
		req.Header.Set(httpchat.HeaderUser, "alice")
		req.Header.Set(httpchat.HeaderDevice, "phone")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("%s with a 2 MiB body = %d, want 400", path, resp.StatusCode)
		}
	}
}

// TestSendIDValidation (audit S5): an over-long or NUL-carrying client_msg_id used to reach
// Postgres, fail there (index row size / invalid byte), come back as 500 "retry", and make the
// client resend the same doomed message forever. They are now final 400s. (The inc field this test
// also covered went away with dev_seq in v1/2.)
func TestSendIDValidation(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	long := strings.Repeat("a", httpchat.MaxClientID+1)
	for name, in := range map[string]proto.SendItem{
		"long id": {ClientMsgID: long, Body: "x"},
		"NUL id":  {ClientMsgID: "v\x00-2", Body: "x"},
	} {
		if code, e := postSendErr(t, srv.URL, "alice", "phone", 1, in, nil); code != http.StatusBadRequest || e.Code != proto.CodeBadRequest {
			t.Errorf("%s: %d %q, want 400 bad_request", name, code, e.Code)
		}
	}
	ok := proto.SendItem{ClientMsgID: strings.Repeat("b", httpchat.MaxClientID), Body: "x"}
	if code := postSend(t, srv.URL, "alice", "phone", 1, ok, nil); code != http.StatusOK {
		t.Fatalf("64-byte id = %d, want 200", code)
	}
}

// TestSendCounted (ZL-M6 WP3): every SEND answer is counted by result, the "rate" and "errors"
// of the RED metrics on /debug/vars.
func TestSendCounted(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	ok0, forbidden0 := sendsOf("ok"), sendsOf(proto.CodeForbidden)
	postSend(t, srv.URL, "alice", "phone", 1, proto.SendItem{ClientMsgID: "m-1", Body: "x"}, nil)
	postSend(t, srv.URL, "carol", "pc", 1, proto.SendItem{ClientMsgID: "m-2", Body: "x"}, nil)
	if sendsOf("ok")-ok0 != 1 || sendsOf(proto.CodeForbidden)-forbidden0 != 1 {
		t.Fatalf("sends ok +%d forbidden +%d, want +1 each", sendsOf("ok")-ok0, sendsOf(proto.CodeForbidden)-forbidden0)
	}
}

// sendsOf reads one entry of the "sends" counter map.
func sendsOf(result string) int64 {
	if v, ok := metrics.Sends.Get(result).(*expvar.Int); ok {
		return v.Value()
	}
	return 0
}
