package auth

import (
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

var (
	secret = []byte("0123456789abcdef0123456789abcdef")
	now    = time.Unix(1_800_000_000, 0)
)

// mint gives alice's phone a 10-minute token issued now.
func mint(t *testing.T) string {
	t.Helper()
	return Mint(secret, Claims{Sub: "alice", Dev: "phone", Iss: Issuer, Aud: Audience,
		Iat: now.Unix(), Exp: now.Add(10 * time.Minute).Unix()})
}

// TestTokenRoundTrip (ZL-M7 A9, handbook ch16 "which JWT claims do you validate"): a token the
// login service minted verifies and yields the identity inside it, never one the client claims.
func TestTokenRoundTrip(t *testing.T) {
	c, err := Verify(secret, mint(t), now)
	if err != nil {
		t.Fatal(err)
	}
	if c.Sub != "alice" || c.Dev != "phone" {
		t.Fatalf("claims = %+v", c)
	}
}

// TestTokenRefusals pins the validation ORDER and every reason a token is refused. The order
// matters: the signature is checked before any claim is believed, and the algorithm is pinned
// before the signature, so a token that says {"alg":"none"} is refused without being "verified"
// by an empty signature, the classic JWT library bug.
func TestTokenRefusals(t *testing.T) {
	good := mint(t)
	parts := strings.Split(good, ".")
	none := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none","typ":"JWT"}`)) + "." + parts[1] + "."
	forged := parts[0] + "." + base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"bob","dev":"phone","iss":"chat-login","aud":"chat","iat":1800000000,"exp":1800000600}`)) + "." + parts[2]
	cases := []struct {
		name  string
		token string
		at    time.Time
		want  error
	}{
		{"not three parts", "abc.def", now, ErrMalformed},
		{"alg none", none, now, ErrAlgorithm},
		{"payload swapped to bob", forged, now, ErrSignature},
		{"other secret", Mint([]byte("another-secret-another-secret-32"), Claims{Sub: "alice", Dev: "phone", Iss: Issuer, Aud: Audience, Exp: now.Add(time.Hour).Unix()}), now, ErrSignature},
		{"expired", good, now.Add(11 * time.Minute), ErrExpired},
		{"wrong issuer", Mint(secret, Claims{Sub: "alice", Dev: "phone", Iss: "evil", Aud: Audience, Exp: now.Add(time.Hour).Unix()}), now, ErrClaims},
		{"wrong audience", Mint(secret, Claims{Sub: "alice", Dev: "phone", Iss: Issuer, Aud: "other-app", Exp: now.Add(time.Hour).Unix()}), now, ErrClaims},
		{"no device", Mint(secret, Claims{Sub: "alice", Iss: Issuer, Aud: Audience, Exp: now.Add(time.Hour).Unix()}), now, ErrClaims},
	}
	for _, c := range cases {
		if _, err := Verify(secret, c.token, c.at); !errors.Is(err, c.want) {
			t.Errorf("%s: err = %v, want %v", c.name, err, c.want)
		}
	}
}

// signed builds a core call as the CS would, signed at time at.
func signed(at time.Time) *http.Request {
	r, _ := http.NewRequest(http.MethodPost, "http://core/send", strings.NewReader(`{"conv_id":1,"client_msg_id":"a","body":"hi"}`))
	r.Header.Set(proto.HeaderUser, "alice")
	r.Header.Set(proto.HeaderDevice, "phone")
	SignRequest(secret, r, at)
	return r
}

// TestSignedIdentityHeaders (ZL-M7 A9): the core used to trust X-Chat-User from anyone who
// could reach its port. Now the CS signs user, device, method, path and time with the shared
// secret, and the core refuses a call whose identity was edited, whose signature is missing, or
// that is older than the replay window.
func TestSignedIdentityHeaders(t *testing.T) {
	if err := VerifyRequest(secret, signed(now), now); err != nil {
		t.Fatalf("a fresh signed call: %v", err)
	}
	r := signed(now)
	r.Header.Set(proto.HeaderUser, "bob")
	if err := VerifyRequest(secret, r, now); !errors.Is(err, ErrSignature) {
		t.Fatalf("user swapped after signing: %v, want ErrSignature", err)
	}
	r = signed(now)
	r.URL.Path = "/recall"
	if err := VerifyRequest(secret, r, now); !errors.Is(err, ErrSignature) {
		t.Fatalf("path changed after signing: %v, want ErrSignature", err)
	}
	// The review of ZL-M7 found the first version signed everything but the body: anyone who
	// captured one signed call could send ANY body as that user for 30s.
	r = signed(now)
	r.Body = io.NopCloser(strings.NewReader(`{"conv_id":2,"client_msg_id":"evil","body":"injected"}`))
	if err := VerifyRequest(secret, r, now); !errors.Is(err, ErrSignature) {
		t.Fatalf("body swapped after signing: %v, want ErrSignature", err)
	}
	r = signed(now)
	if err := VerifyRequest(secret, r, now); err != nil {
		t.Fatal(err)
	}
	if b, _ := io.ReadAll(r.Body); !strings.Contains(string(b), `"client_msg_id":"a"`) {
		t.Fatalf("handler sees body %q after verification, want the original", b)
	}
	r = signed(now)
	r.Header.Del(proto.HeaderSig)
	if err := VerifyRequest(secret, r, now); !errors.Is(err, ErrMalformed) {
		t.Fatalf("unsigned: %v, want ErrMalformed", err)
	}
	if err := VerifyRequest(secret, signed(now.Add(-2*ReplayWindow)), now); !errors.Is(err, ErrExpired) {
		t.Fatalf("replayed old call: %v, want ErrExpired", err)
	}
}

// TestCallerIdentity: with a secret, /media and /keys believe only the signed device token and
// ignore the identity headers a client can set itself (impersonation); without one, the headers
// are the identity and their absence is ErrNoIdentity.
func TestCallerIdentity(t *testing.T) {
	req := func(authz string, hdr bool) *http.Request {
		r, _ := http.NewRequest("GET", "http://core/media", nil)
		if authz != "" {
			r.Header.Set("Authorization", authz)
		}
		if hdr {
			r.Header.Set(proto.HeaderUser, "mallory")
			r.Header.Set(proto.HeaderDevice, "evil")
		}
		return r
	}
	n := time.Now()
	tok := Mint(secret, Claims{Sub: "alice", Dev: "phone", Iss: Issuer, Aud: Audience,
		Iat: n.Unix(), Exp: n.Add(10 * time.Minute).Unix()})
	if u, d, err := Caller(nil, req("", true)); err != nil || u != "mallory" || d != "evil" {
		t.Fatalf("trusting mode = %q %q %v, want the headers", u, d, err)
	}
	if _, _, err := Caller(nil, req("", false)); !errors.Is(err, ErrNoIdentity) {
		t.Fatalf("no headers, no secret: err = %v, want ErrNoIdentity", err)
	}
	if _, _, err := Caller(secret, req("", true)); err == nil {
		t.Fatal("with a secret, identity headers alone were accepted")
	}
	if u, d, err := Caller(secret, req("Bearer "+tok, true)); err != nil || u != "alice" || d != "phone" {
		t.Fatalf("with a token = %q %q %v, want alice/phone from the token, not the headers", u, d, err)
	}
}

// TestBearerParsing: only an exact "Bearer " prefix yields a token; other schemes and a missing
// header yield "", which Verify then refuses.
func TestBearerParsing(t *testing.T) {
	for hdr, want := range map[string]string{"Bearer abc.def": "abc.def", "Basic abc": "", "bearer abc": "", "": ""} {
		r, _ := http.NewRequest("GET", "http://x", nil)
		if hdr != "" {
			r.Header.Set("Authorization", hdr)
		}
		if got := Bearer(r); got != want {
			t.Errorf("Bearer(%q) = %q, want %q", hdr, got, want)
		}
	}
}

// TestSidRoundTrip: the session id travels in the token and comes back from Verify; a token
// minted without one (every pre-login token) still verifies, with an empty Sid.
func TestSidRoundTrip(t *testing.T) {
	tok := Mint(secret, Claims{Sub: "alice", Dev: "phone", Sid: "s1", Iss: Issuer, Aud: Audience,
		Iat: now.Unix(), Exp: now.Add(10 * time.Minute).Unix()})
	c, err := Verify(secret, tok, now)
	if err != nil || c.Sid != "s1" {
		t.Fatalf("claims = %+v, err = %v", c, err)
	}
	c, err = Verify(secret, mint(t), now)
	if err != nil || c.Sid != "" {
		t.Fatalf("claims = %+v, err = %v", c, err)
	}
}

// TestVerifyForLogout: logout accepts an expired token so a user can always sign out, but only
// one issued within maxAge, and every other check (signature, issuer, audience) still applies.
func TestVerifyForLogout(t *testing.T) {
	const maxAge = 7 * 24 * time.Hour
	mk := func(iat, exp time.Time) string {
		return Mint(secret, Claims{Sub: "alice", Dev: "phone", Sid: "s1", Iss: Issuer, Aud: Audience,
			Iat: iat.Unix(), Exp: exp.Unix()})
	}
	expired := mk(now.Add(-35*time.Minute), now.Add(-20*time.Minute))
	if _, err := Verify(secret, expired, now); !errors.Is(err, ErrExpired) {
		t.Fatalf("Verify of expired token = %v", err)
	}
	c, err := VerifyForLogout(secret, expired, now, maxAge)
	if err != nil || c.Sid != "s1" {
		t.Fatalf("claims = %+v, err = %v", c, err)
	}
	old := mk(now.Add(-8*24*time.Hour), now.Add(-8*24*time.Hour+15*time.Minute))
	if _, err := VerifyForLogout(secret, old, now, maxAge); !errors.Is(err, ErrExpired) {
		t.Fatalf("old token err = %v", err)
	}
	if _, err := VerifyForLogout([]byte("another-secret-another-secret-12"), expired, now, maxAge); !errors.Is(err, ErrSignature) {
		t.Fatalf("bad signature err = %v", err)
	}
	bad := Mint(secret, Claims{Sub: "alice", Dev: "phone", Iss: "other", Aud: Audience,
		Iat: now.Unix(), Exp: now.Unix()})
	if _, err := VerifyForLogout(secret, bad, now, maxAge); !errors.Is(err, ErrClaims) {
		t.Fatalf("wrong issuer err = %v", err)
	}
}
