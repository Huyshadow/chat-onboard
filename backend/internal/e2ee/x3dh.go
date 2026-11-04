package e2ee

import (
	"bytes"
	"crypto/hkdf"
	"crypto/sha256"
	"errors"
)

// x3dhInfo is the HKDF info string of the X3DH KDF (spec §2.2: "an ASCII string identifying the
// application").
const x3dhInfo = "zalo-x3dh-1"

// ErrPreKeyMismatch means the responder was handed prekeys that do not match what the initiator
// says it used: the wrong SPK id, or an OPK on one side only.
var ErrPreKeyMismatch = errors.New("e2ee: initial message names a prekey the responder did not supply")

// InitialMessage is what the initiator attaches to its first ratchet message(s) so the responder
// can run its half of X3DH: who I am, my ephemeral key, and which of your prekeys I used (spec
// §3.3). The responder looks up the private halves by SPKID / OPKID, then deletes that OPK.
type InitialMessage struct {
	Identity  IdentityKey `json:"identity"`
	Ephemeral []byte      `json:"ek"`
	SPKID     uint32      `json:"spk_id"`
	OPKID     *uint32     `json:"opk_id,omitempty"`
}

// x3dhKDF is the spec's KDF (§2.2): HKDF-SHA256 over F ‖ KM with F = 32 0xFF bytes, a zero salt
// of hash length, and our info string. F exists in Signal so the input can never be mistaken for
// an XEdDSA signing input; we keep it to match the spec byte for byte in shape.
func x3dhKDF(dhs ...[]byte) ([]byte, error) {
	ikm := bytes.Repeat([]byte{0xFF}, 32)
	for _, d := range dhs {
		ikm = append(ikm, d...)
	}
	return hkdf.Key(sha256.New, ikm, make([]byte, sha256.Size), x3dhInfo, KeySize)
}

// x3dhAD is the associated data both sides bind into every message of the session:
// IK_A ‖ IK_B, each in its 64-byte Sign ‖ DH form. If a server swapped either identity, the two
// sides would compute different AD and every message would fail authentication.
func x3dhAD(initiator, responder IdentityKey) []byte {
	return append(initiator.Bytes(), responder.Bytes()...)
}

// X3DHInitiate is Alice's half of X3DH (spec §3.3). It verifies Bob's bundle, generates an
// ephemeral key EK_A, and computes
//
//	DH1 = DH(IK_A, SPK_B)  mutual authentication: only Bob's SPK holder and Alice's IK holder can compute it
//	DH2 = DH(EK_A, IK_B)   mutual authentication, the other way round
//	DH3 = DH(EK_A, SPK_B)  forward secrecy: EK_A is erased right after
//	DH4 = DH(EK_A, OPK_B)  only with an OPK: a later SPK theft cannot recompute this session
//
// It returns the 32-byte shared secret SK, the associated data, and the InitialMessage for Bob.
// EK_A's private half is dropped when this function returns.
func X3DHInitiate(self *Identity, peer Bundle) (sk, ad []byte, init InitialMessage, err error) {
	if err := VerifyBundle(peer); err != nil {
		return nil, nil, InitialMessage{}, err
	}
	ek, err := newX25519()
	if err != nil {
		return nil, nil, InitialMessage{}, err
	}
	dh1, err := x25519(self.DHPriv, peer.SPK)
	if err != nil {
		return nil, nil, InitialMessage{}, err
	}
	dh2, err := x25519(ek, peer.Identity.DH)
	if err != nil {
		return nil, nil, InitialMessage{}, err
	}
	dh3, err := x25519(ek, peer.SPK)
	if err != nil {
		return nil, nil, InitialMessage{}, err
	}
	dhs := [][]byte{dh1, dh2, dh3}
	ekPub, _ := x25519Pub(ek)
	me := self.Public()
	init = InitialMessage{Identity: me, Ephemeral: ekPub, SPKID: peer.SPKID}
	if peer.OPK != nil {
		dh4, err := x25519(ek, peer.OPK.Pub)
		if err != nil {
			return nil, nil, InitialMessage{}, err
		}
		dhs = append(dhs, dh4)
		id := peer.OPK.ID
		init.OPKID = &id
	}
	sk, err = x3dhKDF(dhs...)
	if err != nil {
		return nil, nil, InitialMessage{}, err
	}
	return sk, x3dhAD(me, peer.Identity), init, nil
}

// X3DHRespond is Bob's half: the same four DH values with the roles mirrored. spk and opk are
// Bob's private prekeys that init names (opk nil when init.OPKID is nil). After a successful
// first decrypt the caller must DELETE that OPK private key: that is what makes it one-time.
func X3DHRespond(self *Identity, spk *SignedPreKey, opk *OneTimePreKey, init InitialMessage) (sk, ad []byte, err error) {
	if !init.Identity.valid() || len(init.Ephemeral) != 32 {
		return nil, nil, ErrBadKey
	}
	if spk == nil || spk.ID != init.SPKID {
		return nil, nil, ErrPreKeyMismatch
	}
	if (init.OPKID == nil) != (opk == nil) || (opk != nil && opk.ID != *init.OPKID) {
		return nil, nil, ErrPreKeyMismatch
	}
	dh1, err := x25519(spk.Priv, init.Identity.DH)
	if err != nil {
		return nil, nil, err
	}
	dh2, err := x25519(self.DHPriv, init.Ephemeral)
	if err != nil {
		return nil, nil, err
	}
	dh3, err := x25519(spk.Priv, init.Ephemeral)
	if err != nil {
		return nil, nil, err
	}
	dhs := [][]byte{dh1, dh2, dh3}
	if opk != nil {
		dh4, err := x25519(opk.Priv, init.Ephemeral)
		if err != nil {
			return nil, nil, err
		}
		dhs = append(dhs, dh4)
	}
	sk, err = x3dhKDF(dhs...)
	if err != nil {
		return nil, nil, err
	}
	return sk, x3dhAD(init.Identity, self.Public()), nil
}
