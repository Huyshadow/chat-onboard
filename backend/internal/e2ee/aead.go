package e2ee

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/sha256"
	"errors"
	"fmt"
)

// KeySize is the size of every symmetric key in this package: message keys, chain keys, root
// keys, file keys, and X3DH shared secrets. 32 bytes = 256 bits.
const KeySize = 32

// aeadInfo domain-separates the HKDF that turns a message key into an AES key and a nonce, so the
// same 32 bytes used anywhere else (they never are, but a bug could) would not yield this pair.
const aeadInfo = "chat-e2ee/aead-1"

// Errors callers can match with errors.Is. They are deliberately coarse: a decrypt failure does
// not say WHY (wrong key, wrong AD, flipped bit), because a precise error is an oracle.
var (
	ErrDecrypt        = errors.New("e2ee: message failed authentication")
	ErrBadKey         = errors.New("e2ee: malformed key")
	ErrBadSignature   = errors.New("e2ee: signature does not verify")
	ErrReplay         = errors.New("e2ee: message key already used or deleted (replay?)")
	ErrTooManySkipped = errors.New("e2ee: message is too far ahead of the chain (MaxSkip)")
	ErrNoSendChain    = errors.New("e2ee: session cannot send yet: the responder must receive first")
)

// aeadFor expands a single-use 32-byte message key into an AES-256-GCM instance and its 12-byte
// nonce, as the Double Ratchet spec (§5.2, "recommended cryptographic algorithms") suggests:
// HKDF(mk) → encryption key ‖ IV.
//
// WHY a deterministic nonce is safe here: GCM breaks catastrophically when one (key, nonce) pair
// encrypts two different plaintexts (the XOR of the plaintexts leaks and the auth key is
// recoverable). Every message key in this package is used for exactly ONE encryption: chain
// keys move forward after each derivation, and the client encrypts once (cli Crypto.Seal, before
// the message enters the outbox) and stores the ciphertext (E2EE.md §3). So the derived nonce is unique per key by construction. A
// retry that RE-encrypted with the same message key would reuse the nonce — which is why the
// "encrypt once, before Save" rule is load-bearing.
//
// It panics on a key that is not KeySize bytes: every caller passes a key it derived itself.
func aeadFor(key []byte) (cipher.AEAD, []byte) {
	if len(key) != KeySize {
		panic(fmt.Sprintf("e2ee: message key must be %d bytes, got %d", KeySize, len(key)))
	}
	okm, err := hkdf.Key(sha256.New, key, nil, aeadInfo, 32+12)
	if err != nil {
		panic(err) // HKDF-SHA256 only fails for an output longer than 255*32 bytes
	}
	block, err := aes.NewCipher(okm[:32])
	if err != nil {
		panic(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		panic(err)
	}
	return gcm, okm[32:]
}

// Seal encrypts plaintext under a single-use 32-byte message key with AES-256-GCM, binding ad
// (associated data: authenticated but not encrypted). The result is ciphertext ‖ 16-byte tag.
// Never call Seal twice with the same key (see aeadFor).
func Seal(key, plaintext, ad []byte) []byte {
	gcm, nonce := aeadFor(key)
	return gcm.Seal(nil, nonce, plaintext, ad)
}

// Open reverses Seal. Any change to the key, the ciphertext, or ad returns ErrDecrypt. This is
// what stops the server moving a ciphertext to another conversation or presenting it as another
// sender's: the client puts conversation, sender user and sender device in ad (cli contentAD,
// E2EE.md §7), so the tag no longer matches.
func Open(key, ciphertext, ad []byte) ([]byte, error) {
	if len(key) != KeySize {
		return nil, ErrBadKey
	}
	gcm, nonce := aeadFor(key)
	pt, err := gcm.Open(nil, nonce, ciphertext, ad)
	if err != nil {
		return nil, ErrDecrypt
	}
	return pt, nil
}
