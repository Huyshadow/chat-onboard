package tcp

import (
	"net"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/auth"
)

var csSecret = []byte("cs-test-secret-cs-test-secret-cs")

// token mints a device token for user/device valid for a minute.
func token(user, device string) string {
	now := time.Now()
	return auth.Mint(csSecret, auth.Claims{Sub: user, Dev: device, Iss: auth.Issuer, Aud: auth.Audience,
		Iat: now.Unix(), Exp: now.Add(time.Minute).Unix()})
}

// helloWith dials and sends HELLO with tok, returning the connection and the first frame type.
func helloWith(t *testing.T, addr, user, device, tok string) (net.Conn, proto.Type) {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	proto.WriteFrame(conn, proto.Hello, proto.HelloMsg{V: proto.ProtocolVersion, User: user, Device: device, Token: tok})
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	typ, _, err := proto.ReadFrame(conn)
	if err != nil {
		t.Fatalf("reading HELLO answer: %v", err)
	}
	return conn, typ
}

// TestHelloNeedsAToken (ZL-M7 A9, handbook ch16 STRIDE "spoofing", edge ③): with an auth secret
// the CS no longer believes the user in HELLO. No token, a token for someone else, or a token
// for another device of the same user each get the plain "bad HELLO" ERROR the CS already sends
// (no ref, no new code: DeskFlow's contract) and the socket is closed.
func TestHelloNeedsAToken(t *testing.T) {
	s := startStackWith(t, func(c *Config) { c.AuthSecret = csSecret })
	for name, tok := range map[string]string{
		"no token":       "",
		"bob's token":    token("bob", "phone"),
		"alice's laptop": token("alice", "laptop"),
		"garbage":        "a.b.c",
	} {
		conn, typ := helloWith(t, s.addr, "alice", "phone", tok)
		if typ != proto.Error {
			t.Errorf("%s: first frame %v, want ERROR", name, typ)
			continue
		}
		conn.SetReadDeadline(time.Now().Add(time.Second))
		if _, _, err := proto.ReadFrame(conn); err == nil {
			t.Errorf("%s: socket still open after a refused HELLO", name)
		}
	}
}

// TestTokenAuthenticatedSessionWorks: with a valid token the session behaves exactly as before,
// and the CS signs its core calls, which the core (also configured with the secret) requires:
// the SEND is ACKed end to end.
func TestTokenAuthenticatedSessionWorks(t *testing.T) {
	s := startStackWith(t, func(c *Config) { c.AuthSecret = csSecret })
	conn, typ := helloWith(t, s.addr, "alice", "phone", token("alice", "phone"))
	if typ != proto.HelloOK {
		t.Fatalf("first frame %v, want HELLO_OK", typ)
	}
	c := &client{t: t, conn: conn}
	c.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "t-1", Body: "hi"})
	var ack proto.AckMsg
	c.expect(proto.Ack, &ack)
	if ack.Seq != 1 {
		t.Fatalf("ack = %+v", ack)
	}
}
