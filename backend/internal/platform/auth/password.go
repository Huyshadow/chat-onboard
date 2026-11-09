package auth

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"sync"

	"golang.org/x/crypto/argon2"
)

// Argon2id cost, the OWASP minimum profile (19 MiB, 2 passes, 1 lane). They are constants, not
// config: the PHC string stores the parameters a hash was made with so they can be raised later,
// and VerifyPassword refuses anything weaker than these so a tampered row cannot downgrade the cost.
const (
	argonMemory  = 19456 // KiB
	argonTime    = 2
	argonThreads = 1
	argonSaltLen = 16
	argonKeyLen  = 32
)

// Upper bounds on the parameters VerifyPassword will honor from a stored string. The string is
// data, so without a cap a row with m=4294967295 would make argon2.IDKey try to allocate ~4 TiB
// (a fatal OOM, not a recoverable error) and a huge t would pin a CPU. 4x the current memory and
// 10 passes leave room to raise the cost later without letting a bad row take the process down.
const (
	argonMaxMemory  = 4 * argonMemory // KiB
	argonMaxTime    = 10
	argonMaxThreads = 8
)

// ErrBadLogin means a login name broke the rules in NormalizeLogin.
var ErrBadLogin = errors.New("auth: login must be 1-64 characters of a-z 0-9 . _ -")

// maxLoginLen keeps user ids short enough for every table and header they end up in.
const maxLoginLen = 64

// NormalizeLogin returns the canonical form of a login name: trimmed and lowercased, 1-64 chars of
// [a-z0-9._-]. The result IS the user_id, so "Alice" and "alice " can never be two accounts and
// no character that is special in a header, a path or the Redis key space gets in.
func NormalizeLogin(s string) (string, error) {
	s = strings.ToLower(strings.TrimSpace(s))
	if s == "" || len(s) > maxLoginLen {
		return "", ErrBadLogin
	}
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9', r == '.', r == '_', r == '-':
		default:
			return "", ErrBadLogin
		}
	}
	return s, nil
}

// HashPassword returns pw as a PHC string, $argon2id$v=19$m=..,t=..,p=..$salt$hash, with a fresh
// random salt (raw base64, no padding). Argon2id is memory-hard, so stolen hashes are expensive to
// brute-force on GPUs, unlike a fast hash such as SHA-256.
func HashPassword(pw string) (string, error) {
	salt := make([]byte, argonSaltLen)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("auth: salt: %w", err)
	}
	key := argon2.IDKey([]byte(pw), salt, argonTime, argonMemory, argonThreads, argonKeyLen)
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s", argon2.Version, argonMemory, argonTime,
		argonThreads, base64.RawStdEncoding.EncodeToString(salt), base64.RawStdEncoding.EncodeToString(key)), nil
}

// VerifyPassword reports whether pw matches the PHC string. It re-derives with the parameters
// IN the string (so old hashes keep working after the constants are raised) but returns false for
// anything malformed, weaker than the constants or above the caps (see argonMaxMemory), and
// compares in constant time.
func VerifyPassword(encoded, pw string) bool {
	parts := strings.Split(encoded, "$")
	// "$argon2id$v=19$m,t,p$salt$hash" splits into a leading "" and five fields.
	if len(parts) != 6 || parts[0] != "" || parts[1] != "argon2id" {
		return false
	}
	var version int
	if n, err := fmt.Sscanf(parts[2], "v=%d", &version); n != 1 || err != nil || version != argon2.Version {
		return false
	}
	var m, t uint32
	var p uint8
	if n, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &m, &t, &p); n != 3 || err != nil {
		return false
	}
	if m < argonMemory || t < argonTime || p < argonThreads {
		return false
	}
	if m > argonMaxMemory || t > argonMaxTime || p > argonMaxThreads {
		return false
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil || len(salt) < argonSaltLen {
		return false
	}
	want, err := base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil || len(want) < argonKeyLen {
		return false
	}
	got := argon2.IDKey([]byte(pw), salt, t, m, p, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}

// dummyHash is a valid hash of a throwaway password, computed once on first use (not at package
// init, so every binary importing auth does not pay a derivation at start-up), so DummyVerify
// costs the same as a real VerifyPassword.
var dummyHash = sync.OnceValue(func() string {
	h, _ := HashPassword("chat-dummy-password")
	return h
})

// DummyVerify burns one Argon2id derivation and discards the result. Login calls it when the user
// does not exist, so "unknown user" and "wrong password" take the same time and the response does
// not reveal which logins are registered.
func DummyVerify(pw string) { VerifyPassword(dummyHash(), pw) }
