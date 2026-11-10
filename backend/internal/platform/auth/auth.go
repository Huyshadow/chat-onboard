// Package auth is authentication for backend (ZL-M7 A9, handbook ch16 §16.2). Until ZL-M7 the
// CS trusted the `user` in HELLO and the core trusted X-Chat-User from anyone who could reach its
// port, so `zcli --user bob` WAS bob. Two mechanisms close that, both keyed by one shared secret
// (env CHAT_AUTH_SECRET; empty = the old trusting demo, so DeskFlow and the e2e suite run as
// before):
//
//   - Device tokens (edge ③). A login service (here `chat token`) mints a short-lived HS256 JWT
//     naming a user and a device. The CS checks it at HELLO, the media service as a Bearer token.
//     Identity comes from the verified token, never from what the client says next to it.
//   - Signed identity headers (edge ④, ⑤). The CS signs X-Chat-User/Device with an HMAC over the
//     method, path and time; the core refuses calls without a valid one. A forwarding core
//     re-signs. This is the "core trusts only the CS" rule, enforced instead of assumed.
//
// HS256 (a MAC) works because the same operator runs the login service, the CS and the core. If a
// third party had to verify tokens without being able to mint them, the answer is RS256/EdDSA:
// sign with a private key, verify with the public one (handbook "hash vs MAC vs signature").
package auth

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// Issuer and Audience are the iss/aud every token must carry: a token minted for another
// service with the same secret, or by someone else, is not accepted here.
const (
	Issuer   = "chat-login"
	Audience = "chat"
)

// Leeway absorbs clock skew between the minting and the verifying machine.
const Leeway = 30 * time.Second

// ReplayWindow bounds how old a signed core call may be. The signature covers the body, so a
// captured call can only be replayed AS IS inside the window: the dedupe key (client_msg_id)
// makes that harmless for SEND and cursors only move forward, which is why a window is enough
// and a nonce store is not needed. (The first ZL-M7 version left the body out, so a captured
// call was a 30-second licence to send anything as that user; the branch review caught it.)
const ReplayWindow = 30 * time.Second

// Validation failures, in the order Verify checks them.
var (
	ErrMalformed = errors.New("auth: malformed")
	ErrAlgorithm = errors.New("auth: algorithm not allowed")
	ErrSignature = errors.New("auth: bad signature")
	ErrExpired   = errors.New("auth: expired or not yet valid")
	ErrClaims    = errors.New("auth: wrong issuer, audience or subject")
)

// Claims is the token payload: who (sub), which device (dev), which login session (sid, empty
// for tokens minted before login existed, e.g. `chat token`), minted by whom (iss) for whom
// (aud), and when it stops being valid (exp).
type Claims struct {
	Sub string `json:"sub"`
	Dev string `json:"dev"`
	Sid string `json:"sid,omitempty"`
	Iss string `json:"iss"`
	Aud string `json:"aud"`
	Iat int64  `json:"iat"`
	Exp int64  `json:"exp"`
}

// header is the only JOSE header this package mints or accepts.
var header = base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))

// mac is HMAC-SHA256 of msg under secret.
func mac(secret []byte, msg string) []byte {
	h := hmac.New(sha256.New, secret)
	h.Write([]byte(msg))
	return h.Sum(nil)
}

// Mint returns c as a signed HS256 JWT: base64url(header).base64url(claims).base64url(mac).
func Mint(secret []byte, c Claims) string {
	payload, _ := json.Marshal(c)
	signing := header + "." + base64.RawURLEncoding.EncodeToString(payload)
	return signing + "." + base64.RawURLEncoding.EncodeToString(mac(secret, signing))
}

// Verify checks a token in the order that keeps a forged one from ever being believed:
//
//  1. shape: three base64url parts;
//  2. algorithm PINNED to HS256 (never read "alg" to pick how to verify: {"alg":"none"} or an
//     RS256→HS256 swap is how JWT libraries got broken);
//  3. signature, compared in constant time (hmac.Equal), BEFORE parsing any claim;
//  4. time: exp (and iat not in the future) with Leeway;
//  5. iss, aud, and that sub and dev are present.
//
// Only then is the identity returned, and authorization (membership, CanReadMedia) still runs
// on every resource afterwards: authentication says who, not what they may touch.
func Verify(secret []byte, token string, now time.Time) (Claims, error) {
	c, err := parseSigned(secret, token)
	if err != nil {
		return Claims{}, err
	}
	if now.After(time.Unix(c.Exp, 0).Add(Leeway)) || time.Unix(c.Iat, 0).After(now.Add(Leeway)) {
		return Claims{}, ErrExpired
	}
	return checkClaims(c)
}

// VerifyForLogout is Verify without the exp check: /auth/logout must work for a user whose
// 15-minute access token has just expired, or they could not sign out. Instead the token must have
// been issued within maxAge (the refresh lifetime) and not in the future, so an old leaked token
// cannot be used to end a session forever. Signature, algorithm, issuer, audience and identity are
// checked exactly as in Verify; only /auth/logout may call it, because it ends a session and
// grants no access.
func VerifyForLogout(secret []byte, token string, now time.Time, maxAge time.Duration) (Claims, error) {
	c, err := parseSigned(secret, token)
	if err != nil {
		return Claims{}, err
	}
	iat := time.Unix(c.Iat, 0)
	if now.Sub(iat) > maxAge || iat.After(now.Add(Leeway)) {
		return Claims{}, ErrExpired
	}
	return checkClaims(c)
}

// parseSigned is Verify's steps 1-3 plus decoding: it returns claims only once the shape,
// pinned algorithm and signature have passed, so nothing in them is believed before that.
func parseSigned(secret []byte, token string) (Claims, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return Claims{}, ErrMalformed
	}
	hdr, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return Claims{}, ErrMalformed
	}
	var h struct {
		Alg string `json:"alg"`
	}
	if json.Unmarshal(hdr, &h) != nil || h.Alg != "HS256" {
		return Claims{}, ErrAlgorithm
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || !hmac.Equal(sig, mac(secret, parts[0]+"."+parts[1])) {
		return Claims{}, ErrSignature
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return Claims{}, ErrMalformed
	}
	var c Claims
	if json.Unmarshal(payload, &c) != nil {
		return Claims{}, ErrMalformed
	}
	return c, nil
}

// checkClaims is Verify's last step: iss, aud, and that sub and dev are present.
func checkClaims(c Claims) (Claims, error) {
	if c.Iss != Issuer || c.Aud != Audience || c.Sub == "" || c.Dev == "" {
		return Claims{}, ErrClaims
	}
	return c, nil
}

// requestMAC is the HMAC a signed core call carries: identity, method, path, time and the
// body's sha256, joined by a separator that can't appear in any of them (ids are NUL-free).
func requestMAC(secret []byte, r *http.Request, ts string, body []byte) string {
	sum := sha256.Sum256(body)
	msg := strings.Join([]string{"chat-core-call/2", r.Method, r.URL.Path,
		r.Header.Get(proto.HeaderUser), r.Header.Get(proto.HeaderDevice), ts, hex.EncodeToString(sum[:])}, "\x00")
	return hex.EncodeToString(mac(secret, msg))
}

// maxSignedBody bounds what VerifyRequest reads to hash: one frame, like every chat endpoint.
const maxSignedBody = proto.MaxFrame + 1

// SignRequest sets HeaderSig on a core call whose identity headers and body are already set.
// Call it last: changing the identity, method, path or body afterwards invalidates it. The body
// is read through GetBody (set by http.NewRequest for in-memory bodies), so it stays sendable.
func SignRequest(secret []byte, r *http.Request, now time.Time) {
	var body []byte
	if r.GetBody != nil {
		if rc, err := r.GetBody(); err == nil {
			body, _ = io.ReadAll(rc)
			rc.Close()
		}
	}
	ts := strconv.FormatInt(now.Unix(), 10)
	r.Header.Set(proto.HeaderSig, ts+"."+requestMAC(secret, r, ts, body))
}

// VerifyRequest checks HeaderSig: present, made with secret over this request's identity,
// method, path and body, and no older (or newer) than ReplayWindow. It reads the body (bounded)
// to hash it and puts it back, so the handler decodes exactly the bytes that were verified.
func VerifyRequest(secret []byte, r *http.Request, now time.Time) error {
	ts, sig, ok := strings.Cut(r.Header.Get(proto.HeaderSig), ".")
	if !ok {
		return ErrMalformed
	}
	var body []byte
	if r.Body != nil {
		b, err := io.ReadAll(io.LimitReader(r.Body, maxSignedBody))
		if err != nil {
			return ErrMalformed
		}
		r.Body.Close()
		body = b
		r.Body = io.NopCloser(bytes.NewReader(body))
	}
	if !hmac.Equal([]byte(sig), []byte(requestMAC(secret, r, ts, body))) {
		return ErrSignature
	}
	sec, err := strconv.ParseInt(ts, 10, 64)
	if err != nil {
		return ErrMalformed
	}
	if d := now.Sub(time.Unix(sec, 0)); d > ReplayWindow || d < -ReplayWindow {
		return fmt.Errorf("%w: signed %s ago", ErrExpired, d)
	}
	return nil
}

// Bearer returns the token of an "Authorization: Bearer <token>" header, or "".
func Bearer(r *http.Request) string {
	tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		return ""
	}
	return tok
}

// ErrNoIdentity means a direct client call (media, keys) named no user or device.
var ErrNoIdentity = errors.New("auth: no identity")

// Caller identifies a client calling the core directly (/media, /keys), not through a CS. With
// a secret, the identity is the verified Bearer device token and the identity headers are
// ignored, since the client sets them itself. Without one (the trusting demo), the headers are
// believed.
func Caller(secret []byte, r *http.Request) (user, device string, err error) {
	if secret == nil {
		user, device = r.Header.Get(proto.HeaderUser), r.Header.Get(proto.HeaderDevice)
		if user == "" || device == "" {
			return "", "", ErrNoIdentity
		}
		return user, device, nil
	}
	c, err := Verify(secret, Bearer(r), time.Now())
	if err != nil {
		return "", "", err
	}
	return c.Sub, c.Dev, nil
}
