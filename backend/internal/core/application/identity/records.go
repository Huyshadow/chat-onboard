// Package identity is the E2EE key directory and mailbox (ZL-M7 A10, learning/chat/E2EE.md §4).
// Everything stored here is public (identity keys, prekeys) or opaque (mail is sealed by the
// client): the server can route keys but never use them. It is still the trust point of the whole
// scheme: whoever controls these rows can add a device to a user, which is what safety numbers
// expose.
package identity

import "errors"

// Caller is who is asking: the identity the HTTP adapter verified (platform/auth.Caller), never a
// user claimed in a request body.
type Caller struct{ User, Device string }

// DeviceKeys is one device's published identity and signed prekey.
type DeviceKeys struct {
	User, Device string
	IKSig, IKDH  []byte
	SPKID        int64
	SPK, SPKSig  []byte
}

// PreKey is one one-time prekey.
type PreKey struct {
	ID  int64
	Pub []byte
}

// DeviceBundle is what an initiator needs for one device: its keys and at most one popped OTPK.
type DeviceBundle struct {
	DeviceKeys
	OPK *PreKey // nil when the device has run out: X3DH still works, with weaker first-message guarantees
}

// Mail is one sealed item waiting for a device (a sender-key distribution message).
type Mail struct {
	ID                   int64
	ToUser, ToDevice     string
	FromUser, FromDevice string
	Sealed               []byte
}

// ErrNoDevice means a user has published no keys yet, so nobody can encrypt to them.
var ErrNoDevice = errors.New("store: no E2EE device")

// Limits on what one request may store: a prekey batch, a mail batch, one item.
const (
	MaxOPKs     = 200
	MaxMail     = 1000
	MaxMailItem = 16 << 10
)

// Key sizes (bytes): Ed25519 and X25519 public keys, and an Ed25519 signature.
const (
	keyLen = 32
	sigLen = 64
)

// What the services refuse with; the HTTP adapter maps each to a status.
var (
	// ErrBadRequest marks a request that will never succeed as sent.
	ErrBadRequest = errors.New("identity: bad request")
	// ErrNotMember means the caller is not in the conversation. The adapter answers 404, so the
	// answer doesn't confirm the conversation exists.
	ErrNotMember = errors.New("identity: not a member")
)
