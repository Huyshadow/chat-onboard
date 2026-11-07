package keys_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/testenv"
)

// call sends one request as user/dev and decodes a 2xx answer into out.
func call(t *testing.T, base, method, path, user string, in, out any) int {
	t.Helper()
	var body []byte
	if in != nil {
		body, _ = json.Marshal(in)
	}
	req, _ := http.NewRequest(method, base+path, bytes.NewReader(body))
	req.Header.Set(proto.HeaderUser, user)
	req.Header.Set(proto.HeaderDevice, "dev")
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

// key32 is a fake 32-byte key filled with b.
func key32(b byte) []byte { return bytes.Repeat([]byte{b}, 32) }

// TestDirectoryRoundTrip (ZL-M7 E2): bob publishes; alice fetches his bundle and gets his keys
// plus one one-time prekey, which is then gone from the directory.
func TestDirectoryRoundTrip(t *testing.T) {
	st, err := postgres.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	srv := httptest.NewServer(corewire.NewKeys(corewire.KeysConfig{Store: st}))
	t.Cleanup(srv.Close)

	pub := proto.PublishKeysReq{Identity: proto.IdentityKey{Sign: key32(1), DH: key32(2)}, SPKID: 7, SPK: key32(3),
		SPKSig: bytes.Repeat([]byte{4}, 64), OPKs: []proto.PreKeyPub{{ID: 1, Pub: key32(5)}, {ID: 2, Pub: key32(6)}}}
	if code := call(t, srv.URL, http.MethodPost, "/keys/publish", "bob", pub, nil); code != http.StatusNoContent {
		t.Fatalf("publish = %d", code)
	}
	var b proto.BundleResp
	if code := call(t, srv.URL, http.MethodPost, "/keys/bundle", "alice", proto.BundleReq{User: "bob"}, &b); code != http.StatusOK {
		t.Fatalf("bundle = %d", code)
	}
	if len(b.Devices) != 1 || b.Devices[0].SPKID != 7 || b.Devices[0].OPK == nil || b.Devices[0].OPK.ID != 1 {
		t.Fatalf("bundle = %+v", b)
	}
	var n map[string]int
	call(t, srv.URL, http.MethodGet, "/keys/count", "bob", nil, &n)
	if n["count"] != 1 {
		t.Fatalf("count after one fetch = %d, want 1", n["count"])
	}
}

// TestConvKeysAreMembersOnly: the device list of a conversation is who a sender will encrypt
// to; carol (not in conv 1) must not read it or switch the conversation's mode.
func TestConvKeysAreMembersOnly(t *testing.T) {
	st, err := postgres.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	srv := httptest.NewServer(corewire.NewKeys(corewire.KeysConfig{Store: st}))
	t.Cleanup(srv.Close)
	if code := call(t, srv.URL, http.MethodGet, "/keys/conv/1", "carol", nil, nil); code != http.StatusNotFound {
		t.Fatalf("carol reads conv 1 keys = %d, want 404", code)
	}
	if code := call(t, srv.URL, http.MethodPost, "/keys/conv/1/enable", "carol", nil, nil); code != http.StatusNotFound {
		t.Fatalf("carol enables conv 1 = %d, want 404", code)
	}
	var c proto.ConvKeysResp
	if code := call(t, srv.URL, http.MethodPost, "/keys/conv/1/enable", "alice", nil, nil); code != http.StatusOK {
		t.Fatalf("alice enables = %d", code)
	}
	call(t, srv.URL, http.MethodGet, "/keys/conv/1", "bob", nil, &c)
	if !c.E2EE {
		t.Fatalf("conv 1 after enable = %+v", c)
	}
}

// TestMailSenderIsTheCaller: the "from" of a mail item is whoever posted it, not what the body
// claims, so a recipient knows which pairwise session to open it with.
func TestMailSenderIsTheCaller(t *testing.T) {
	st, err := postgres.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	srv := httptest.NewServer(corewire.NewKeys(corewire.KeysConfig{Store: st}))
	t.Cleanup(srv.Close)
	in := proto.MailReq{Items: []proto.MailItem{{ToUser: "bob", ToDevice: "dev", FromUser: "mallory", Sealed: []byte("x")}}}
	if code := call(t, srv.URL, http.MethodPost, "/keys/mail", "alice", in, nil); code != http.StatusNoContent {
		t.Fatalf("post = %d", code)
	}
	var got proto.MailReq
	call(t, srv.URL, http.MethodGet, "/keys/mail", "bob", nil, &got)
	if len(got.Items) != 1 || got.Items[0].FromUser != "alice" {
		t.Fatalf("mail = %+v, want one item from alice", got)
	}
	call(t, srv.URL, http.MethodPost, "/keys/mail/ack", "bob", proto.MailAck{IDs: []int64{got.Items[0].ID}}, nil)
	call(t, srv.URL, http.MethodGet, "/keys/mail", "bob", nil, &got)
	if len(got.Items) != 0 {
		t.Fatalf("after ack: %+v", got)
	}
}

// TestDevicesListsIdentitiesOnly: GET /keys/devices/{user} is what a safety number is computed
// over: every device's identity key, but never a signed or one-time prekey (those are for the
// bundle fetch, which pops them), and an unknown user is an empty list, not an error.
func TestDevicesListsIdentitiesOnly(t *testing.T) {
	st, err := postgres.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	srv := httptest.NewServer(corewire.NewKeys(corewire.KeysConfig{Store: st}))
	t.Cleanup(srv.Close)
	pub := proto.PublishKeysReq{Identity: proto.IdentityKey{Sign: key32(1), DH: key32(2)}, SPKID: 7, SPK: key32(3),
		SPKSig: bytes.Repeat([]byte{4}, 64), OPKs: []proto.PreKeyPub{{ID: 1, Pub: key32(5)}}}
	if code := call(t, srv.URL, http.MethodPost, "/keys/publish", "bob", pub, nil); code != http.StatusNoContent {
		t.Fatalf("publish = %d", code)
	}
	var out proto.BundleResp
	if code := call(t, srv.URL, http.MethodGet, "/keys/devices/bob", "alice", nil, &out); code != http.StatusOK {
		t.Fatalf("devices = %d", code)
	}
	if len(out.Devices) != 1 || out.Devices[0].Device != "dev" || !bytes.Equal(out.Devices[0].Identity.Sign, key32(1)) ||
		!bytes.Equal(out.Devices[0].Identity.DH, key32(2)) || out.Devices[0].OPK != nil || out.Devices[0].SPK != nil {
		t.Fatalf("devices = %+v, want bob's identity only", out)
	}
	if n := (map[string]int{}); call(t, srv.URL, http.MethodGet, "/keys/count", "bob", nil, &n) != http.StatusOK || n["count"] != 1 {
		t.Fatalf("listing devices consumed a prekey: %v", n)
	}
	var none proto.BundleResp
	if code := call(t, srv.URL, http.MethodGet, "/keys/devices/nobody", "alice", nil, &none); code != http.StatusOK || none.Devices == nil || len(none.Devices) != 0 {
		t.Fatalf("unknown user = %d %+v, want 200 and an empty list", code, none)
	}
}

// TestStoreFailureAnswers503Retry: with Postgres unusable the directory must answer 503 "retry"
// so the client resends, not a final-looking error.
func TestStoreFailureAnswers503Retry(t *testing.T) {
	st, err := postgres.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(corewire.NewKeys(corewire.KeysConfig{Store: st}))
	t.Cleanup(srv.Close)
	st.Close()
	if code := call(t, srv.URL, http.MethodGet, "/keys/devices/bob", "alice", nil, nil); code != http.StatusServiceUnavailable {
		t.Fatalf("devices with the store down = %d, want 503", code)
	}
}

// TestKeysAuthConfiguredAndUnconfigured: without CHAT_AUTH_SECRET the identity headers are
// believed (the trusting demo) and missing ones are a 400; with it only a valid Bearer token
// identifies the caller, the headers are ignored and a missing or forged token is a 401.
func TestKeysAuthConfiguredAndUnconfigured(t *testing.T) {
	st, err := postgres.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	secret := []byte("test-secret-test-secret-test-secret")
	open := httptest.NewServer(corewire.NewKeys(corewire.KeysConfig{Store: st}))
	t.Cleanup(open.Close)
	locked := httptest.NewServer(corewire.NewKeys(corewire.KeysConfig{Store: st, AuthSecret: secret}))
	t.Cleanup(locked.Close)

	get := func(base, bearer, user string) int {
		req, _ := http.NewRequest(http.MethodGet, base+"/keys/count", nil)
		if user != "" {
			req.Header.Set(proto.HeaderUser, user)
			req.Header.Set(proto.HeaderDevice, "dev")
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	now := time.Now()
	tok := auth.Mint(secret, auth.Claims{Sub: "bob", Dev: "dev", Iss: auth.Issuer, Aud: auth.Audience,
		Iat: now.Unix(), Exp: now.Add(time.Minute).Unix()})
	if code := get(open.URL, "", "bob"); code != http.StatusOK {
		t.Errorf("unconfigured with headers = %d, want 200", code)
	}
	if code := get(open.URL, "", ""); code != http.StatusBadRequest {
		t.Errorf("unconfigured without identity = %d, want 400", code)
	}
	if code := get(locked.URL, tok, ""); code != http.StatusOK {
		t.Errorf("configured with a valid token = %d, want 200", code)
	}
	if code := get(locked.URL, "", "bob"); code != http.StatusUnauthorized {
		t.Errorf("configured with headers only = %d, want 401", code)
	}
	if code := get(locked.URL, tok+"x", "bob"); code != http.StatusUnauthorized {
		t.Errorf("configured with a forged token = %d, want 401", code)
	}
}
