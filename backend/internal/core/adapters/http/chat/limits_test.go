package chat_test

import (
	"bytes"
	"errors"
	"expvar"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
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
	for _, path := range []string{"/read", "/delivered", "/send"} {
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

// TestSendIDValidation (audit S5): an over-long or NUL-carrying client_msg_id or inc used to
// reach Postgres, fail there (index row size / invalid byte), come back as 500 "retry", and make
// the client resend the same doomed message forever. They are now final 400s.
func TestSendIDValidation(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	long := strings.Repeat("a", httpchat.MaxClientID+1)
	for name, in := range map[string]proto.SendMsg{
		"long id":  {ConvID: 1, ClientMsgID: long, Body: "x"},
		"long inc": {ConvID: 1, ClientMsgID: "v-1", Body: "x", DevSeq: 1, Inc: long},
		"NUL id":   {ConvID: 1, ClientMsgID: "v\x00-2", Body: "x"},
		"NUL inc":  {ConvID: 1, ClientMsgID: "v-3", Body: "x", DevSeq: 1, Inc: "i\x00"},
	} {
		if code, e := postErr(t, srv.URL, "/send", "alice", "phone", in); code != http.StatusBadRequest || e.Code != proto.CodeBadRequest {
			t.Errorf("%s: %d %q, want 400 bad_request", name, code, e.Code)
		}
	}
	ok := proto.SendMsg{ConvID: 1, ClientMsgID: strings.Repeat("b", httpchat.MaxClientID), Body: "x", DevSeq: 1, Inc: strings.Repeat("c", httpchat.MaxClientID)}
	if code := post(t, srv.URL, "/send", "alice", "phone", ok, nil); code != http.StatusOK {
		t.Fatalf("64-byte id and inc = %d, want 200", code)
	}
}

// TestSendCounted (ZL-M6 WP3): every SEND answer is counted by result, the "rate" and "errors"
// of the RED metrics on /debug/vars.
func TestSendCounted(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	ok0, forbidden0 := sendsOf("ok"), sendsOf(proto.CodeForbidden)
	post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "m-1", Body: "x"}, nil)
	post(t, srv.URL, "/send", "carol", "pc", proto.SendMsg{ConvID: 1, ClientMsgID: "m-2", Body: "x"}, nil)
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

// TestStatusForRoundTrip (ZL-M6, audit Q1): a forwarded SEND's answer crosses two cores. Every
// failure must come back out of httpchat.ErrorFromOwner as the same kind of error it went into httpchat.StatusFor
// as, or the receiving core would answer the client differently from the owner (a final
// "out of order, expect 7" turned into a blind retry, or a retry into a final refusal).
func TestStatusForRoundTrip(t *testing.T) {
	for _, err := range []error{&chat.OutOfOrderError{Expect: 7}, chat.ErrNotAllowed, chat.ErrUserDisabled, chat.ErrDeviceRevoked, appchat.ErrBadRequest, appchat.ErrRetry, errors.New("boom")} {
		status, e := httpchat.StatusFor(err, "ref-1")
		if e.Ref != "ref-1" {
			t.Errorf("%v: ref %q lost", err, e.Ref)
		}
		back := httpchat.ErrorFromOwner(status, e)
		status2, e2 := httpchat.StatusFor(back, "ref-1")
		if e2 != e || (status2 != status && status != http.StatusInternalServerError) {
			t.Errorf("%v: %d %+v came back as %d %+v", err, status, e, status2, e2)
		}
	}
}
