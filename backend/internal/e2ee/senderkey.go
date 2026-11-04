package e2ee

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"errors"
)

const (
	skADLabel  = "zalo-sk-1"
	skSigLabel = "zalo-skm-sig-1"
)

// ErrUnknownSenderKey means a message names a key id this SenderKey is not: the sender rotated
// and its new DistributionMessage has not arrived (or was never sent to us: we were removed).
var ErrUnknownSenderKey = errors.New("e2ee: message is for a different sender key id")

// ErrNotOwner means Encrypt was called on a receiver's copy, which has no signing private key.
var ErrNotOwner = errors.New("e2ee: only the owner of a sender key can encrypt with it")

// SenderKey is one sender's chain for one conversation (WhatsApp whitepaper, "Group Messages"),
// and E2EE.md §2's choice for ALL conversation content, 1:1 included: each message is encrypted
// ONCE, so the Log still stores one row per message. The owner holds SignPriv; every receiver
// device holds a copy made from a DistributionMessage, with SignPub only.
//
// The chain is a plain symmetric KDF chain (kdfCK): forward secrecy yes (old keys cannot be
// recomputed from the current chain key), post-compromise security no (there is no DH step; a
// thief of the chain key reads everything until the owner rotates to a new key id). That is why
// E2EE.md §2 rotates on membership/device change and every 100 messages / 7 days.
type SenderKey struct {
	KeyID     uint32             `json:"key_id"`
	Iteration uint32             `json:"iter"` // index of the next message key ChainKey will yield
	ChainKey  []byte             `json:"ck"`
	SignPub   []byte             `json:"sign_pub"`
	SignPriv  []byte             `json:"sign_priv,omitempty"` // owner only
	Skipped   []SkippedSenderKey `json:"skipped,omitempty"`   // receiver only
}

// SkippedSenderKey is a message key a receiver derived for an iteration that has not arrived.
type SkippedSenderKey struct {
	Iteration uint32 `json:"iter"`
	MK        []byte `json:"mk"`
}

// DistributionMessage (an "SKDM") is what the owner sends, over each pairwise Double Ratchet
// session, to every device that should read its messages: key id, the CURRENT iteration and
// chain key, and the signing public key. A device that joins later gets a later iteration and so
// cannot derive earlier message keys: "a new device cannot read history" falls out of this.
type DistributionMessage struct {
	KeyID     uint32 `json:"key_id"`
	Iteration uint32 `json:"iter"`
	ChainKey  []byte `json:"ck"`
	SignPub   []byte `json:"sign_pub"`
}

// SenderKeyMessage is one encrypted conversation message: what goes into messages.sealed.
// Signature covers everything else (and the caller's AD), so a member who knows the chain key
// still cannot forge a message in the owner's name.
type SenderKeyMessage struct {
	KeyID      uint32 `json:"key_id"`
	Iteration  uint32 `json:"iter"`
	Ciphertext []byte `json:"ct"`
	Signature  []byte `json:"sig"`
}

// NewSenderKey creates a fresh owner-side sender key: random chain key, new Ed25519 signing key,
// iteration 0. Pick a new keyID on every rotation so receivers can tell old from new.
func NewSenderKey(keyID uint32) (*SenderKey, error) {
	ck := make([]byte, KeySize)
	if _, err := rand.Read(ck); err != nil {
		return nil, err
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	return &SenderKey{KeyID: keyID, ChainKey: ck, SignPub: pub, SignPriv: priv}, nil
}

// Distribution snapshots the owner's current position as an SKDM. Messages already sent are NOT
// readable from it, by design.
func (k *SenderKey) Distribution() DistributionMessage {
	return DistributionMessage{KeyID: k.KeyID, Iteration: k.Iteration, ChainKey: clone(k.ChainKey), SignPub: clone(k.SignPub)}
}

// NewSenderKeyFromDistribution builds a receiver's copy from an SKDM (after the SKDM itself was
// decrypted from a pairwise session, which is what authenticates its origin).
func NewSenderKeyFromDistribution(d DistributionMessage) (*SenderKey, error) {
	if len(d.ChainKey) != KeySize || len(d.SignPub) != ed25519.PublicKeySize {
		return nil, ErrBadKey
	}
	return &SenderKey{KeyID: d.KeyID, Iteration: d.Iteration, ChainKey: clone(d.ChainKey), SignPub: clone(d.SignPub)}, nil
}

// skAD is the AEAD associated data: label ‖ key id ‖ iteration ‖ len ‖ caller AD. Binding the
// iteration means a ciphertext cannot be relabelled with another iteration's key slot.
func skAD(keyID, iter uint32, ad []byte) []byte {
	b := make([]byte, 0, len(skADLabel)+12+len(ad))
	b = append(b, skADLabel...)
	b = binary.BigEndian.AppendUint32(b, keyID)
	b = binary.BigEndian.AppendUint32(b, iter)
	b = binary.BigEndian.AppendUint32(b, uint32(len(ad)))
	return append(b, ad...)
}

// skSigned is the byte string the owner signs: label ‖ key id ‖ iteration ‖ len ‖ caller AD ‖
// ciphertext. Signing the AD too means a member cannot take the owner's signed ciphertext and
// claim it belongs to another conversation or sender (the client's AD names both).
func skSigned(keyID, iter uint32, ad, ct []byte) []byte {
	b := make([]byte, 0, len(skSigLabel)+12+len(ad)+len(ct))
	b = append(b, skSigLabel...)
	b = binary.BigEndian.AppendUint32(b, keyID)
	b = binary.BigEndian.AppendUint32(b, iter)
	b = binary.BigEndian.AppendUint32(b, uint32(len(ad)))
	b = append(b, ad...)
	return append(b, ct...)
}

// Encrypt (owner only) steps the chain once, encrypts with that message key, signs, and forgets
// the key. The caller must persist the advanced SenderKey in the same Save as the outbox entry
// that holds the result (E2EE.md §3, "encrypt exactly once").
func (k *SenderKey) Encrypt(plaintext, ad []byte) (*SenderKeyMessage, error) {
	if len(k.SignPriv) != ed25519.PrivateKeySize {
		return nil, ErrNotOwner
	}
	if k.Iteration == ^uint32(0) {
		return nil, ErrTooManySkipped
	}
	ck, mk := kdfCK(k.ChainKey)
	iter := k.Iteration
	ct := Seal(mk, plaintext, skAD(k.KeyID, iter, ad))
	sig := ed25519.Sign(ed25519.PrivateKey(k.SignPriv), skSigned(k.KeyID, iter, ad, ct))
	k.ChainKey = ck
	k.Iteration++
	return &SenderKeyMessage{KeyID: k.KeyID, Iteration: iter, Ciphertext: ct, Signature: sig}, nil
}

// Decrypt (receiver side) verifies the signature FIRST — before touching the chain, so a forged
// message cannot make us derive or burn keys — then finds the message key:
//   - an iteration behind the chain: only a stored skipped key works, and it is removed on use
//     (a replay finds nothing: ErrReplay);
//   - an iteration ahead: derive and store the keys in between (at most MaxSkip of them).
//
// Like Session.Decrypt it works on a copy and commits only if the AEAD also verifies.
func (k *SenderKey) Decrypt(m *SenderKeyMessage, ad []byte) ([]byte, error) {
	if m == nil {
		return nil, ErrDecrypt
	}
	if m.KeyID != k.KeyID {
		return nil, ErrUnknownSenderKey
	}
	if len(k.SignPub) != ed25519.PublicKeySize || !ed25519.Verify(ed25519.PublicKey(k.SignPub), skSigned(m.KeyID, m.Iteration, ad, m.Ciphertext), m.Signature) {
		return nil, ErrBadSignature
	}
	c := k.clone()
	mk, err := c.keyFor(m.Iteration)
	if err != nil {
		return nil, err
	}
	pt, err := Open(mk, m.Ciphertext, skAD(m.KeyID, m.Iteration, ad))
	if err != nil {
		return nil, err
	}
	*k = *c
	return pt, nil
}

// keyFor returns (and forgets) the message key for iteration iter, on a scratch copy.
func (k *SenderKey) keyFor(iter uint32) ([]byte, error) {
	if iter < k.Iteration {
		for i := range k.Skipped {
			s := k.Skipped[i]
			if s.Iteration == iter {
				k.Skipped = append(k.Skipped[:i:i], k.Skipped[i+1:]...) // delete-after-use: the replay defence
				return s.MK, nil
			}
		}
		return nil, ErrReplay
	}
	if uint64(iter) > uint64(k.Iteration)+MaxSkip {
		return nil, ErrTooManySkipped
	}
	for k.Iteration < iter {
		ck, mk := kdfCK(k.ChainKey)
		k.Skipped = append(k.Skipped, SkippedSenderKey{Iteration: k.Iteration, MK: mk})
		k.ChainKey = ck
		k.Iteration++
	}
	if over := len(k.Skipped) - MaxSkippedKeys; over > 0 {
		k.Skipped = append([]SkippedSenderKey(nil), k.Skipped[over:]...)
	}
	ck, mk := kdfCK(k.ChainKey)
	k.ChainKey = ck
	k.Iteration++
	return mk, nil
}

// clone deep-copies the key so Decrypt can roll back.
func (k *SenderKey) clone() *SenderKey {
	c := *k
	c.ChainKey, c.SignPub, c.SignPriv = clone(k.ChainKey), clone(k.SignPub), clone(k.SignPriv)
	if k.Skipped != nil {
		c.Skipped = make([]SkippedSenderKey, len(k.Skipped))
		for i, s := range k.Skipped {
			c.Skipped[i] = SkippedSenderKey{Iteration: s.Iteration, MK: clone(s.MK)}
		}
	}
	return &c
}
