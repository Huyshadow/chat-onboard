package tcp

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/testenv"
	"github.com/redis/go-redis/v9"
)

var csSecret = []byte("cs-test-secret-cs-test-secret-cs")

// token mints a device token for user/device valid for a minute.
func token(user, device string) string {
	now := time.Now()
	return auth.Mint(csSecret, auth.Claims{Sub: user, Dev: device, Iss: auth.Issuer, Aud: auth.Audience,
		Iat: now.Unix(), Exp: now.Add(time.Minute).Unix()})
}

// sidToken mints a device token carrying session id sid, expiring at exp.
func sidToken(user, device, sid string, exp time.Time) string {
	now := time.Now()
	return auth.Mint(csSecret, auth.Claims{Sub: user, Dev: device, Sid: sid, Iss: auth.Issuer, Aud: auth.Audience,
		Iat: now.Unix(), Exp: exp.Unix()})
}

// helloWith dials and sends HELLO with tok, returning the connection and the first frame type.
func helloWith(t *testing.T, addr, user, device, tok string) (net.Conn, proto.Type) {
	t.Helper()
	conn, typ, _ := helloFrame(t, addr, user, device, tok)
	return conn, typ
}

// helloFrame is helloWith that also returns the first frame's body.
func helloFrame(t *testing.T, addr, user, device, tok string) (net.Conn, proto.Type, []byte) {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	proto.WriteFrame(conn, proto.Hello, proto.HelloMsg{V: proto.ProtocolVersion, User: user, Device: device, Token: tok})
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	typ, body, err := proto.ReadFrame(conn)
	if err != nil {
		t.Fatalf("reading HELLO answer: %v", err)
	}
	return conn, typ, body
}

// wantError reads the next frame of conn and requires an ERROR with code, then EOF: the CS says
// why and hangs up.
func wantError(t *testing.T, conn net.Conn, code string, within time.Duration) {
	t.Helper()
	conn.SetReadDeadline(time.Now().Add(within))
	typ, body, err := proto.ReadFrame(conn)
	if err != nil {
		t.Fatalf("waiting for ERROR %s: %v", code, err)
	}
	var e proto.ErrorMsg
	if typ != proto.Error || json.Unmarshal(body, &e) != nil || e.Code != code {
		t.Fatalf("got frame %v %s, want ERROR %s", typ, body, code)
	}
	_, _, err = proto.ReadFrame(conn)
	if ne, ok := err.(net.Error); err == nil || (ok && ne.Timeout()) {
		t.Fatalf("socket still open after ERROR %s: %v", code, err)
	}
}

// closedRedis is a client for the test Redis that has already been closed: every call on it fails.
func closedRedis(t *testing.T) *redis.Client {
	t.Helper()
	testenv.Redis(t) // skips when CHAT_REDIS is unset
	down := redis.NewClient(&redis.Options{Addr: os.Getenv("CHAT_REDIS"), DB: testenv.TestRedisDB})
	down.Close()
	return down
}

// authStack is a CS with auth on and the revocation check wired to its Redis.
func authStack(t *testing.T, tweak func(*Config)) stack {
	return startStackWith(t, func(c *Config) {
		c.AuthSecret = csSecret
		if tweak != nil {
			tweak(c)
		}
	})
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
	if ack.ServerID != 1 {
		t.Fatalf("ack = %+v", ack)
	}
}

// TestHelloBadTokenIsUnauthenticated: a token that fails to verify is "unauthenticated" so the
// client knows to fetch a fresh one; a HELLO that is malformed (no user) stays "bad_request".
func TestHelloBadTokenIsUnauthenticated(t *testing.T) {
	s := authStack(t, nil)
	_, typ, body := helloFrame(t, s.addr, "alice", "phone", "a.b.c")
	var e proto.ErrorMsg
	if typ != proto.Error || json.Unmarshal(body, &e) != nil || e.Code != proto.CodeUnauthenticated {
		t.Fatalf("bad token: frame %v %s, want ERROR unauthenticated", typ, body)
	}
	_, typ, body = helloFrame(t, s.addr, "", "phone", token("alice", "phone"))
	if typ != proto.Error || json.Unmarshal(body, &e) != nil || e.Code != proto.CodeBadRequest {
		t.Fatalf("malformed HELLO: frame %v %s, want ERROR bad_request", typ, body)
	}
}

// TestHelloWithRevokedSidRefused: a still-valid token whose session was revoked (the auth service
// leaves auth:revoked:<sid> for the token's remaining life) cannot open a new connection.
func TestHelloWithRevokedSidRefused(t *testing.T) {
	s := authStack(t, nil)
	if err := s.rdb.Set(context.Background(), "auth:revoked:sid-dead", "1", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	conn, typ, body := helloFrame(t, s.addr, "alice", "phone", sidToken("alice", "phone", "sid-dead", time.Now().Add(time.Minute)))
	var e proto.ErrorMsg
	if typ != proto.Error || json.Unmarshal(body, &e) != nil || e.Code != proto.CodeSessionRevoked {
		t.Fatalf("revoked sid: frame %v %s, want ERROR session_revoked", typ, body)
	}
	conn.SetReadDeadline(time.Now().Add(time.Second))
	if _, _, err := proto.ReadFrame(conn); err == nil {
		t.Fatal("socket still open after a refused HELLO")
	}
	// A different, live session of the same user and device is unaffected.
	if _, typ := helloWith(t, s.addr, "alice", "phone", sidToken("alice", "phone", "sid-live", time.Now().Add(time.Minute))); typ != proto.HelloOK {
		t.Fatalf("live sid: first frame %v, want HELLO_OK", typ)
	}
}

// TestHelloRedisDownFailsClosed: when the revocation check cannot be answered the CS refuses with
// "retry" rather than let a possibly revoked session in.
func TestHelloRedisDownFailsClosed(t *testing.T) {
	s := authStack(t, func(c *Config) {
		c.Revocations = csredis.NewRevocations(closedRedis(t))
	})
	_, typ, body := helloFrame(t, s.addr, "alice", "phone", sidToken("alice", "phone", "sid-x", time.Now().Add(time.Minute)))
	var e proto.ErrorMsg
	if typ != proto.Error || json.Unmarshal(body, &e) != nil || e.Code != proto.CodeRetry {
		t.Fatalf("redis down: frame %v %s, want ERROR retry", typ, body)
	}
}

// TestRevokedSidIsKicked: publishing a sid on auth:revoked ends that session's sockets with
// ERROR session_revoked and leaves everyone else connected.
func TestRevokedSidIsKicked(t *testing.T) {
	s := authStack(t, nil)
	exp := time.Now().Add(time.Minute)
	victim, typ := helloWith(t, s.addr, "alice", "phone", sidToken("alice", "phone", "sid-a", exp))
	if typ != proto.HelloOK {
		t.Fatalf("victim HELLO: %v", typ)
	}
	bystander, typ := helloWith(t, s.addr, "bob", "phone", sidToken("bob", "phone", "sid-b", exp))
	if typ != proto.HelloOK {
		t.Fatalf("bystander HELLO: %v", typ)
	}
	if err := s.rdb.Publish(context.Background(), proto.ChannelAuthRevoked, "sid-a").Err(); err != nil {
		t.Fatal(err)
	}
	wantError(t, victim, proto.CodeSessionRevoked, 3*time.Second)

	bystander.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
	if _, _, err := proto.ReadFrame(bystander); err == nil || err == io.EOF {
		t.Fatalf("bystander was disturbed: %v", err)
	}
}

// TestSessionClosedAtTokenExpiry: a socket does not outlive its access token. Leeway is switched
// off here (negative = none) so the test does not wait the production 30 s.
func TestSessionClosedAtTokenExpiry(t *testing.T) {
	s := authStack(t, func(c *Config) { c.Leeway = -1 })
	conn, typ := helloWith(t, s.addr, "alice", "phone", sidToken("alice", "phone", "sid-e", time.Now().Add(time.Second)))
	if typ != proto.HelloOK {
		t.Fatalf("HELLO: %v", typ)
	}
	wantError(t, conn, proto.CodeTokenExpired, 1*time.Second+3*time.Second)
}

// TestTokenWithoutSidStillAccepted: a token minted before sessions existed (no sid) skips the
// revocation lookup, even with Redis unreachable, and still gets a socket.
func TestTokenWithoutSidStillAccepted(t *testing.T) {
	s := authStack(t, func(c *Config) {
		c.Revocations = csredis.NewRevocations(closedRedis(t))
	})
	if _, typ := helloWith(t, s.addr, "alice", "phone", token("alice", "phone")); typ != proto.HelloOK {
		t.Fatalf("first frame %v, want HELLO_OK", typ)
	}
}
