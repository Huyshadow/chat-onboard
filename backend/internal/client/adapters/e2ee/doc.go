// Package e2ee holds the end-to-end encryption primitives of ZL-M7 (work package E1 in
// learning/chat/E2EE.md §5). It is pure: no I/O, no network, no globals but constants. The server
// never imports it; only the client (internal/client/adapters/cryptosession, internal/client/application) and tests do. Stdlib only.
//
// What each file implements:
//
//	aead.go       Seal/Open: AES-256-GCM with key and nonce HKDF-derived from a single-use 32-byte
//	              message key (Double Ratchet spec §5.2).
//	keys.go       Device Identity, signed prekey (SPK), one-time prekeys (OPK), the public Bundle
//	              the key directory serves, and VerifyBundle.
//	x3dh.go       X3DH key agreement (Signal X3DH spec §2–§3): DH1..DH4, the 0xFF-prefixed HKDF,
//	              AD = IK_A ‖ IK_B.
//	ratchet.go    Double Ratchet (Signal spec §3): root and chain KDFs, DH ratchet, MaxSkip,
//	              skipped-key store, delete-after-use. Carries key material between device pairs.
//	senderkey.go  Sender Keys (WhatsApp whitepaper, "Group Messages"): one signed symmetric chain
//	              per sender per conversation, and the DistributionMessage (SKDM) that shares it.
//	stream.go     STREAM chunked AEAD for files (E2EE.md §3 Media): 64 KiB segments, nonce =
//	              counter ‖ last-flag, rejects truncation and reordering.
//	safety.go     60-digit safety numbers over all device identity keys of two users (E2EE.md §4).
//
// Deviation from Signal: Signal has one X25519 identity key and signs with it via XEdDSA. Go has
// no XEdDSA, so each device has an Ed25519 signing key AND an X25519 DH key; the Ed25519 key
// signs the X25519 identity key together with each SPK (keys.go spkMessage), which binds the two.
//
// The "encrypt once" rule (E2EE.md §3): a message is encrypted exactly once (cli Crypto.Seal,
// before the message enters the outbox), and the advanced chain state is saved (fsync) before
// the ciphertext is handed out. Every message
// key here is single-use and its nonce is derived from it, so re-encrypting on retry would reuse
// a (key, nonce) pair — GCM's one fatal misuse — or burn chain iterations. Retries resend the
// stored ciphertext; the server's dedupe returns the first copy.
//
// How the pieces fit (E2EE.md §2): pairwise X3DH + Double Ratchet sessions between devices carry
// only SKDMs; all conversation content, 1:1 included, is a SenderKeyMessage, so the Log still
// stores one ciphertext per message.
package e2ee
