package e2ee

import (
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"fmt"
)

// spkDomain prefixes the bytes the identity signing key signs for a signed prekey, so a signature
// made for this purpose can never be replayed as a signature over something else (a sender-key
// message, a future protocol version).
const spkDomain = "chat-e2ee/spk-1"

// Identity is one DEVICE's long-term key pair set (E2EE.md §2: every device has its own identity,
// Sesame-style). It lives in ~/.backend/<user>-<device>.keys.json (0600) and never leaves the
// device.
//
// Signal uses ONE X25519 key for both Diffie-Hellman and signing (XEdDSA converts it to an Edwards
// key to sign). Go's stdlib has no XEdDSA, so a device holds two keys: an Ed25519 key that signs,
// and an X25519 key that does DH. The Ed25519 key signs the X25519 identity key together with the
// signed prekey (see spkMessage), so the pair is bound and a directory cannot mix-and-match.
type Identity struct {
	SignPriv []byte `json:"sign_priv"` // ed25519.PrivateKey (64 bytes: seed ‖ public)
	DHPriv   []byte `json:"dh_priv"`   // X25519 private scalar (32 bytes)
}

// IdentityKey is the public half of an Identity: what the key directory publishes (columns
// e2e_devices.ik_sig and ik_dh) and what safety numbers are computed over.
type IdentityKey struct {
	Sign []byte `json:"sign"` // Ed25519 public key, 32 bytes
	DH   []byte `json:"dh"`   // X25519 public key, 32 bytes
}

// Bytes is the canonical 64-byte encoding Sign ‖ DH. X3DH's associated data and the safety number
// both use it, so "the identity key of a device" means the same bytes everywhere.
func (k IdentityKey) Bytes() []byte {
	out := make([]byte, 0, 64)
	out = append(out, k.Sign...)
	return append(out, k.DH...)
}

// valid reports whether both halves have the right length. Length checks come before any curve
// operation so a malformed directory entry fails with ErrBadKey, not a panic.
func (k IdentityKey) valid() bool {
	return len(k.Sign) == ed25519.PublicKeySize && len(k.DH) == 32
}

// NewIdentity generates a fresh device identity from crypto/rand.
func NewIdentity() (*Identity, error) {
	_, sk, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	dh, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	return &Identity{SignPriv: sk, DHPriv: dh.Bytes()}, nil
}

// Public returns the publishable half of the identity.
func (id *Identity) Public() IdentityKey {
	priv, err := ecdh.X25519().NewPrivateKey(id.DHPriv)
	if err != nil {
		panic(fmt.Sprintf("e2ee: corrupt identity DH key: %v", err))
	}
	sign := ed25519.PrivateKey(id.SignPriv).Public().(ed25519.PublicKey)
	return IdentityKey{Sign: append([]byte(nil), sign...), DH: priv.PublicKey().Bytes()}
}

// SignedPreKey (SPK) is a medium-term X25519 key the device publishes with a signature from its
// identity signing key. It lets a stranger start a session while the device is offline (X3DH is
// asynchronous), and the signature stops the directory from substituting its own key. Rotate it
// periodically; keep the old private key a while for sessions that were started against it.
type SignedPreKey struct {
	ID   uint32 `json:"id"`
	Priv []byte `json:"priv"`
	Pub  []byte `json:"pub"`
	Sig  []byte `json:"sig"`
}

// OneTimePreKey (OPK) is a single-use X25519 key. The directory hands each one out at most once
// (E2EE.md §4: the SKIP LOCKED pop). When one is used, X3DH gains DH4, so a later theft of the
// SPK private key alone cannot recompute that session's secret.
type OneTimePreKey struct {
	ID   uint32 `json:"id"`
	Priv []byte `json:"priv"`
	Pub  []byte `json:"pub"`
}

// PreKeyPublic is the public half of a one-time prekey, as the directory stores it.
type PreKeyPublic struct {
	ID  uint32 `json:"id"`
	Pub []byte `json:"pub"`
}

// Public returns what the device uploads for this one-time prekey.
func (k OneTimePreKey) Public() PreKeyPublic {
	return PreKeyPublic{ID: k.ID, Pub: append([]byte(nil), k.Pub...)}
}

// spkMessage is the exact byte string the identity key signs for an SPK:
// "chat-e2ee/spk-1" ‖ IK_dh ‖ spk_id (u32 BE) ‖ SPK. Including IK_dh binds the device's X25519
// identity to its Ed25519 identity (our stand-in for XEdDSA's single key); including the id stops
// a directory from relabelling an old SPK as the current one.
func spkMessage(ikDH []byte, id uint32, spk []byte) []byte {
	m := make([]byte, 0, len(spkDomain)+32+4+32)
	m = append(m, spkDomain...)
	m = append(m, ikDH...)
	m = binary.BigEndian.AppendUint32(m, id)
	return append(m, spk...)
}

// NewSignedPreKey generates an SPK with the given id and signs it with the identity.
func NewSignedPreKey(id *Identity, keyID uint32) (*SignedPreKey, error) {
	k, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	pub := k.PublicKey().Bytes()
	sig := ed25519.Sign(ed25519.PrivateKey(id.SignPriv), spkMessage(id.Public().DH, keyID, pub))
	return &SignedPreKey{ID: keyID, Priv: k.Bytes(), Pub: pub, Sig: sig}, nil
}

// NewOneTimePreKeys generates n one-time prekeys with ids firstID, firstID+1, … The client keeps
// the private halves and publishes the public ones; it refills when the directory runs low.
func NewOneTimePreKeys(firstID uint32, n int) ([]OneTimePreKey, error) {
	out := make([]OneTimePreKey, 0, n)
	for i := range n {
		k, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			return nil, err
		}
		out = append(out, OneTimePreKey{ID: firstID + uint32(i), Priv: k.Bytes(), Pub: k.PublicKey().Bytes()})
	}
	return out, nil
}

// Bundle is what POST /keys/bundle returns for one device: everything an initiator needs to run
// X3DH against it while it is offline. OPK is nil when the directory has run out of one-time
// prekeys; X3DH then runs with DH1..DH3 only.
type Bundle struct {
	Identity IdentityKey   `json:"identity"`
	SPKID    uint32        `json:"spk_id"`
	SPK      []byte        `json:"spk"`
	SPKSig   []byte        `json:"spk_sig"`
	OPK      *PreKeyPublic `json:"opk,omitempty"`
}

// Bundle assembles this device's public bundle from its SPK and (optionally) one OPK. Tests and
// the client's publish step use it; the server only ever stores and returns the fields.
func (id *Identity) Bundle(spk *SignedPreKey, opk *OneTimePreKey) Bundle {
	b := Bundle{Identity: id.Public(), SPKID: spk.ID, SPK: append([]byte(nil), spk.Pub...), SPKSig: append([]byte(nil), spk.Sig...)}
	if opk != nil {
		p := opk.Public()
		b.OPK = &p
	}
	return b
}

// VerifyBundle checks key lengths and the SPK signature. An initiator MUST call it (X3DHInitiate
// does) before using a bundle: without it, the server could hand out its own SPK and sit in the
// middle of every new session. It cannot catch a server that substitutes the WHOLE identity —
// that is what safety numbers are for.
func VerifyBundle(b Bundle) error {
	if !b.Identity.valid() || len(b.SPK) != 32 || len(b.SPKSig) != ed25519.SignatureSize {
		return ErrBadKey
	}
	if b.OPK != nil && len(b.OPK.Pub) != 32 {
		return ErrBadKey
	}
	if !ed25519.Verify(ed25519.PublicKey(b.Identity.Sign), spkMessage(b.Identity.DH, b.SPKID, b.SPK), b.SPKSig) {
		return ErrBadSignature
	}
	return nil
}

// x25519 computes DH(priv, pub) on raw bytes. crypto/ecdh rejects an all-zero output (a low-order
// public key), which is the check the X3DH spec asks for.
func x25519(priv, pub []byte) ([]byte, error) {
	sk, err := ecdh.X25519().NewPrivateKey(priv)
	if err != nil {
		return nil, ErrBadKey
	}
	pk, err := ecdh.X25519().NewPublicKey(pub)
	if err != nil {
		return nil, ErrBadKey
	}
	out, err := sk.ECDH(pk)
	if err != nil {
		return nil, ErrBadKey
	}
	return out, nil
}

// x25519Pub derives the public key of a raw X25519 private key.
func x25519Pub(priv []byte) ([]byte, error) {
	sk, err := ecdh.X25519().NewPrivateKey(priv)
	if err != nil {
		return nil, ErrBadKey
	}
	return sk.PublicKey().Bytes(), nil
}

// newX25519 generates a fresh X25519 private key (raw bytes).
func newX25519() ([]byte, error) {
	k, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	return k.Bytes(), nil
}
