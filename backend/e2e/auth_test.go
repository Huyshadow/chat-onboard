//go:build e2e

package e2e

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/authsvc"
)

// authAddr is where the cluster's `chat auth` listens.
const authAddr = "127.0.0.1:18100"

// ---- harness: the auth service and its accounts ------------------------------------------------

// withAuth gives every process this test starts the same CHAT_AUTH_SECRET (the CS verifies HELLO
// tokens with it, the cores require signed CS calls, `chat auth` mints with it). Call it before
// the first node starts. The secret is random per test and never logged.
func (c *cluster) withAuth() {
	c.t.Helper()
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		c.t.Fatal(err)
	}
	procEnv = []string{"CHAT_AUTH_SECRET=" + hex.EncodeToString(b)}
	c.t.Cleanup(func() { procEnv = nil })
}

// upAuth starts the standard topology with auth on, plus the auth service.
func (c *cluster) upAuth() {
	c.t.Helper()
	c.withAuth()
	c.up()
	c.start("auth")
}

// addUser runs `chat user add <login> --password-stdin`, feeding the password on stdin. The
// password never reaches a flag, a log or a failure message.
func addUser(t *testing.T, login, password string) {
	t.Helper()
	cmd := exec.Command(bin, "user", "add", login, "--password-stdin")
	cmd.Env = env("")
	cmd.Stdin = strings.NewReader(password + "\n")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("chat user add %s: %v\n%s", login, err, out)
	}
}

// userCmd runs `chat user disable|enable <login>`.
func userCmd(t *testing.T, sub, login string) {
	t.Helper()
	cmd := exec.Command(bin, "user", sub, login)
	cmd.Env = env("")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("chat user %s %s: %v\n%s", sub, login, err, out)
	}
}

// newPassword is a fresh random password for one test's account.
func newPassword(t *testing.T) string {
	t.Helper()
	b := make([]byte, 12)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b)
}

// authCall POSTs body (JSON) to the auth service and returns the status and raw answer.
func authCall(t *testing.T, path, bearer string, body any) (int, []byte) {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		json.NewEncoder(&buf).Encode(body)
	}
	req, _ := http.NewRequest(http.MethodPost, "http://"+authAddr+path, &buf)
	req.Header.Set("Content-Type", "application/json")
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out bytes.Buffer
	out.ReadFrom(resp.Body)
	return resp.StatusCode, out.Bytes()
}

// tryLogin returns the status and, on 200, the tokens; otherwise the error code.
func tryLogin(t *testing.T, login, password, device string) (int, authsvc.TokenResponse, string) {
	t.Helper()
	code, raw := authCall(t, "/auth/login", "", map[string]string{
		"login": login, "password": password, "device_id": device, "platform": "cli"})
	var tr authsvc.TokenResponse
	var e struct {
		Error string `json:"error"`
	}
	if code == http.StatusOK {
		json.Unmarshal(raw, &tr)
	} else {
		json.Unmarshal(raw, &e)
	}
	return code, tr, e.Error
}

// login logs in and fails the test on anything but 200.
func login(t *testing.T, login, password, device string) authsvc.TokenResponse {
	t.Helper()
	code, tr, e := tryLogin(t, login, password, device)
	if code != http.StatusOK {
		t.Fatalf("login %s/%s: %d %s", login, device, code, e)
	}
	return tr
}

// logout calls /auth/logout with the access token and returns the status.
func logout(t *testing.T, access string) int {
	t.Helper()
	code, _ := authCall(t, "/auth/logout", access, nil)
	return code
}

// refresh calls /auth/refresh and returns the status.
func refresh(t *testing.T, refreshToken string) int {
	t.Helper()
	code, _ := authCall(t, "/auth/refresh", "", map[string]string{"refresh_token": refreshToken})
	return code
}

// ---- harness: a bare protocol client ----------------------------------------------------------

// wire is one raw TCP session to a CS.
type wire struct {
	t    *testing.T
	conn net.Conn
}

// connect dials CS n and sends HELLO with token; it returns the session and the first frame (type
// and body) so a test can assert HELLO_OK or an ERROR.
func connect(t *testing.T, n int, user, device, token string) (*wire, proto.Type, []byte) {
	t.Helper()
	conn, err := net.Dial("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(csPort(n))))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	w := &wire{t: t, conn: conn}
	if err := proto.WriteFrame(conn, proto.Hello, proto.HelloMsg{V: proto.ProtocolVersion, User: user, Device: device, Token: token}); err != nil {
		t.Fatal(err)
	}
	typ, body := w.read(5 * time.Second)
	return w, typ, body
}

// open is connect that requires HELLO_OK.
func open(t *testing.T, n int, user, device, token string) *wire {
	t.Helper()
	w, typ, body := connect(t, n, user, device, token)
	if typ != proto.HelloOK {
		t.Fatalf("%s/%s HELLO: got %v %s, want HELLO_OK", user, device, typ, body)
	}
	return w
}

// read returns the next frame or fails after d.
func (w *wire) read(d time.Duration) (proto.Type, []byte) {
	w.t.Helper()
	w.conn.SetReadDeadline(time.Now().Add(d))
	typ, body, err := proto.ReadFrame(w.conn)
	if err != nil {
		w.t.Fatalf("reading a frame: %v", err)
	}
	return typ, body
}

// readType skips frames until one of type want arrives and returns its body.
func (w *wire) readType(want proto.Type, d time.Duration) []byte {
	w.t.Helper()
	deadline := time.Now().Add(d)
	for {
		typ, body := w.read(time.Until(deadline))
		if typ == want {
			return body
		}
	}
}

// pushed waits for the next MSG_BATCH (v5) and returns its first update's message.
func (w *wire) pushed(d time.Duration) proto.Message {
	w.t.Helper()
	var b proto.MsgBatchMsg
	if err := json.Unmarshal(w.readType(proto.MsgBatch, d), &b); err != nil || len(b.Updates) == 0 || b.Updates[0].Message == nil {
		w.t.Fatalf("MSG_BATCH = %+v (%v), want a message update", b, err)
	}
	return *b.Updates[0].Message
}

// getCore GETs a catch-up endpoint (v5: GET /difference, /history on the core) as the owner of
// token, and decodes the answer into out.
func getCore(t *testing.T, path, token string, out any) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, coreURL(1)+path, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET %s = %d", path, resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		t.Fatal(err)
	}
}

// send SENDs body to conv (a SEND_BATCH of one) and returns the ACK_BATCH's seq for it.
func (w *wire) send(conv int64, id, body string) int64 {
	w.t.Helper()
	ack := w.sendBatch(conv, id, body)
	if len(ack.Items) != 1 || ack.Items[0].Status != proto.AckOK {
		w.t.Fatalf("send %s: %+v, want ok", id, ack)
	}
	return ack.Items[0].ServerID
}

// sendBatch writes a SEND_BATCH of one message and returns its ACK_BATCH.
func (w *wire) sendBatch(conv int64, id, body string) proto.AckBatchMsg {
	w.t.Helper()
	in := proto.SendBatchMsg{ConvID: conv, Items: []proto.SendItem{{ClientMsgID: id, Body: body}}}
	if err := proto.WriteFrame(w.conn, proto.SendBatch, in); err != nil {
		w.t.Fatal(err)
	}
	var ack proto.AckBatchMsg
	if err := json.Unmarshal(w.readType(proto.AckBatch, 10*time.Second), &ack); err != nil {
		w.t.Fatal(err)
	}
	return ack
}

// wantKicked requires ERROR code and then the end of the stream.
func (w *wire) wantKicked(code string) {
	w.t.Helper()
	typ, body := w.read(5 * time.Second)
	var e proto.ErrorMsg
	if typ != proto.Error || json.Unmarshal(body, &e) != nil || e.Code != code {
		w.t.Fatalf("got %v %s, want ERROR %s", typ, body, code)
	}
	w.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, _, err := proto.ReadFrame(w.conn); err == nil {
		w.t.Fatalf("socket still open after ERROR %s", code)
	} else if ne, ok := err.(net.Error); ok && ne.Timeout() {
		w.t.Fatalf("socket not closed after ERROR %s: %v", code, err)
	}
}

// wantOpen requires the socket to stay quiet and open for d.
func (w *wire) wantOpen(d time.Duration) {
	w.t.Helper()
	w.conn.SetReadDeadline(time.Now().Add(d))
	typ, body, err := proto.ReadFrame(w.conn)
	if err == nil {
		w.t.Fatalf("unexpected frame %v %s on a socket that should be idle", typ, body)
	}
	if ne, ok := err.(net.Error); !ok || !ne.Timeout() {
		w.t.Fatalf("socket closed: %v", err)
	}
}

func errorCode(body []byte) string {
	var e proto.ErrorMsg
	json.Unmarshal(body, &e)
	return e.Code
}

// ---- tests ------------------------------------------------------------------------------------

// TestLoginChatAndLogout: two accounts log in, chat over a real CS, core and database, and one logs
// out. The messages are saved, not just relayed; logout ends the session everywhere it matters.
func TestLoginChatAndLogout(t *testing.T) {
	c := newCluster(t)
	c.upAuth()
	pwA, pwB := newPassword(t), newPassword(t)
	addUser(t, "alice", pwA)
	addUser(t, "bob", pwB)

	a := login(t, "alice", pwA, "phone")
	b := login(t, "bob", pwB, "pc")
	alice := open(t, 1, "alice", "phone", a.AccessToken)
	bob := open(t, 1, "bob", "pc", b.AccessToken)

	const text = "hello from a logged-in alice"
	alice.send(1, "e2e-auth-1", text)
	if got := bob.pushed(10 * time.Second); got.Body != text {
		t.Fatalf("bob got %+v, want body %q", got, text)
	}

	if n := queryInts(t, `SELECT count(*) FROM messages WHERE sender_user = 'alice' AND body = $1`, text); n[0] != 1 {
		t.Fatalf("messages rows for alice's text = %d, want 1", n[0])
	}
	if n := queryInts(t, `SELECT count(*) FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > now()`); n[0] != 2 {
		t.Fatalf("live auth_sessions = %d, want 2", n[0])
	}

	// bob reconnects and reads the history over HTTP with his token: the message comes from the
	// database.
	bob.conn.Close()
	bob2 := open(t, 2, "bob", "pc", b.AccessToken)
	var page proto.HistoryResult
	getCore(t, "/history?conv_id=1", b.AccessToken, &page)
	found := false
	for _, m := range page.Messages {
		found = found || m.Body == text
	}
	if !found {
		t.Fatalf("history did not return the message: %+v", page.Messages)
	}

	// bob logs out: his socket is kicked, refresh and a new HELLO with the old token fail; alice stays.
	if code := logout(t, b.AccessToken); code != http.StatusNoContent {
		t.Fatalf("logout = %d, want 204", code)
	}
	bob2.wantKicked(proto.CodeSessionRevoked)
	if code := refresh(t, b.RefreshToken); code != http.StatusUnauthorized {
		t.Fatalf("refresh after logout = %d, want 401", code)
	}
	if _, typ, body := connect(t, 1, "bob", "pc", b.AccessToken); typ != proto.Error || errorCode(body) != proto.CodeSessionRevoked {
		t.Fatalf("HELLO with a logged-out token: %v %s, want ERROR session_revoked", typ, body)
	}
	alice.wantOpen(500 * time.Millisecond)
	alice.send(1, "e2e-auth-2", "still here")
}

// TestLogoutOneDeviceKeepsOther: one account on two devices; logging one out leaves the other.
func TestLogoutOneDeviceKeepsOther(t *testing.T) {
	c := newCluster(t)
	c.upAuth()
	pw := newPassword(t)
	addUser(t, "alice", pw)
	web := login(t, "alice", pw, "web-1")
	electron := login(t, "alice", pw, "electron-1")
	webConn := open(t, 1, "alice", "web-1", web.AccessToken)
	elConn := open(t, 1, "alice", "electron-1", electron.AccessToken)

	if code := logout(t, web.AccessToken); code != http.StatusNoContent {
		t.Fatalf("logout = %d, want 204", code)
	}
	webConn.wantKicked(proto.CodeSessionRevoked)
	elConn.wantOpen(500 * time.Millisecond)
	elConn.send(1, "e2e-auth-3", "from electron")
}

// TestDisableKicksEveryDevice: an operator disabling an account ends all its sessions, blocks login
// and, when re-enabled, allows login again.
func TestDisableKicksEveryDevice(t *testing.T) {
	c := newCluster(t)
	c.upAuth()
	pw := newPassword(t)
	addUser(t, "alice", pw)
	one := login(t, "alice", pw, "web-1")
	two := login(t, "alice", pw, "electron-1")
	oneConn := open(t, 1, "alice", "web-1", one.AccessToken)
	twoConn := open(t, 2, "alice", "electron-1", two.AccessToken)

	userCmd(t, "disable", "alice")
	oneConn.wantKicked(proto.CodeSessionRevoked)
	twoConn.wantKicked(proto.CodeSessionRevoked)
	if code, _, e := tryLogin(t, "alice", pw, "web-1"); code != http.StatusUnauthorized || e != "invalid_credentials" {
		t.Fatalf("login while disabled = %d %s, want 401 invalid_credentials", code, e)
	}
	userCmd(t, "enable", "alice")
	if code, _, e := tryLogin(t, "alice", pw, "web-1"); code != http.StatusOK {
		t.Fatalf("login after enable = %d %s, want 200", code, e)
	}
}

// TestWrongPasswordE2E: a wrong password is 401 invalid_credentials and creates no session.
func TestWrongPasswordE2E(t *testing.T) {
	c := newCluster(t)
	c.upAuth()
	addUser(t, "alice", newPassword(t))
	before := queryInts(t, `SELECT count(*) FROM auth_sessions`)[0]
	if code, _, e := tryLogin(t, "alice", newPassword(t), "web-1"); code != http.StatusUnauthorized || e != "invalid_credentials" {
		t.Fatalf("wrong password = %d %s, want 401 invalid_credentials", code, e)
	}
	if after := queryInts(t, `SELECT count(*) FROM auth_sessions`)[0]; after != before {
		t.Fatalf("auth_sessions went %d -> %d on a failed login", before, after)
	}
}
