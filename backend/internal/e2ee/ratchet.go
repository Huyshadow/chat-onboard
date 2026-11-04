package e2ee

import (
	"bytes"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"math"
)

// MaxSkip is the Double Ratchet's MAX_SKIP (spec §3.2/§4): how many message keys one incoming
// header may make us derive and store ahead of the chain. Without it, one forged header with
// n = 4e9 would make the receiver spin deriving four billion keys (a DoS), and an honest but very
// lossy chain would keep an unbounded pile of keys.
const MaxSkip = 1000

// MaxSkippedKeys caps how many skipped message keys a Session (or SenderKey) keeps in total,
// across chains. When full, the OLDEST are dropped: a message that late is shown as "couldn't
// decrypt". Every stored key is a key an attacker who steals the state file can use, so the
// cap is also a forward-secrecy bound.
const MaxSkippedKeys = 2000

const (
	rkInfo    = "zalo-ratchet-rk-1"
	drADLabel = "zalo-dr-1"
)

// kdfRK is the root KDF (spec §5.2): HKDF-SHA256 with the root key as salt and the DH output as
// input key material, 64 bytes out → (new root key, new chain key). Each DH ratchet step feeds
// fresh DH output in here, which is what gives post-compromise security.
func kdfRK(rk, dhOut []byte) (newRK, ck []byte) {
	okm, err := hkdf.Key(sha256.New, dhOut, rk, rkInfo, 64)
	if err != nil {
		panic(err)
	}
	return okm[:32], okm[32:]
}

// kdfCK is the symmetric chain step (spec §5.2): message key = HMAC-SHA256(ck, 0x01), next chain
// key = HMAC-SHA256(ck, 0x02). HMAC is one-way, so whoever steals today's chain key can derive
// FUTURE keys of this chain but not past ones: forward secrecy inside a chain.
func kdfCK(ck []byte) (nextCK, mk []byte) {
	m := hmac.New(sha256.New, ck)
	m.Write([]byte{0x01})
	mk = m.Sum(nil)
	m = hmac.New(sha256.New, ck)
	m.Write([]byte{0x02})
	return m.Sum(nil), mk
}

// Header is the cleartext ratchet header of one message (spec §3.1): the sender's current
// ratchet public key, the length of its PREVIOUS sending chain (pn), and this message's index in
// the current chain (n). The receiver uses pn to store the keys of messages from the old chain
// that are still in flight, and n to skip ahead within the chain.
type Header struct {
	DH []byte `json:"dh"`
	PN uint32 `json:"pn"`
	N  uint32 `json:"n"`
}

// encode is the deterministic 40-byte encoding DH ‖ pn (u32 BE) ‖ n (u32 BE) that goes into the
// AEAD's associated data. JSON would not do: two JSON encoders can order or space fields
// differently, and then the AD (and the tag) would not match.
func (h Header) encode() []byte {
	b := make([]byte, 0, 40)
	b = append(b, h.DH...)
	b = binary.BigEndian.AppendUint32(b, h.PN)
	return binary.BigEndian.AppendUint32(b, h.N)
}

// Message is one Double Ratchet message. Init is set on the initiator's messages until it has
// received a reply, so a responder that missed the first message can still run X3DH from any
// later one (Signal does the same).
type Message struct {
	Init       *InitialMessage `json:"init,omitempty"`
	Header     Header          `json:"h"`
	Ciphertext []byte          `json:"ct"`
}

// SkippedKey is a message key derived ahead of time for a message that has not arrived yet,
// indexed by (ratchet public key, n). It is deleted the moment it decrypts its message.
type SkippedKey struct {
	DH []byte `json:"dh"`
	N  uint32 `json:"n"`
	MK []byte `json:"mk"`
}

// Session is the Double Ratchet state of one device-pair session (spec §3.2 "state variables").
// Every field is exported so the client can json.Marshal it into its state file in the same
// atomic Save as the outbox (E2EE.md §4). Treat the JSON as a secret: it holds the root key,
// chain keys and skipped message keys.
type Session struct {
	AD       []byte          `json:"ad"`            // X3DH associated data IK_A ‖ IK_B
	RootKey  []byte          `json:"rk"`            // RK
	DHSelf   []byte          `json:"dhs"`           // DHs: our current ratchet PRIVATE key
	DHRemote []byte          `json:"dhr,omitempty"` // DHr: their current ratchet public key
	SendCK   []byte          `json:"cks,omitempty"` // CKs
	RecvCK   []byte          `json:"ckr,omitempty"` // CKr
	Ns       uint32          `json:"ns"`            // next send index in the current chain
	Nr       uint32          `json:"nr"`            // next expected receive index
	PN       uint32          `json:"pn"`            // length of our previous sending chain
	Skipped  []SkippedKey    `json:"skipped,omitempty"`
	Init     *InitialMessage `json:"init,omitempty"` // pending X3DH message, until we receive a reply
}

// StartSession runs X3DH as the initiator against a peer's bundle and initialises the ratchet
// (spec §3.3 RatchetInitAlice): the peer's SPK doubles as its first ratchet public key, so
// Alice can do a DH ratchet step and send immediately.
func StartSession(self *Identity, peer Bundle) (*Session, error) {
	sk, ad, init, err := X3DHInitiate(self, peer)
	if err != nil {
		return nil, err
	}
	s, err := NewInitiatorSession(sk, ad, peer.SPK)
	if err != nil {
		return nil, err
	}
	s.Init = &init
	return s, nil
}

// AcceptSession runs X3DH as the responder for an incoming InitialMessage and initialises the
// ratchet (RatchetInitBob) with the SPK as Bob's first ratchet key pair. Bob cannot send until
// he has decrypted Alice's first message (that message's DH step creates his sending chain).
func AcceptSession(self *Identity, spk *SignedPreKey, opk *OneTimePreKey, init InitialMessage) (*Session, error) {
	sk, ad, err := X3DHRespond(self, spk, opk, init)
	if err != nil {
		return nil, err
	}
	return NewResponderSession(sk, ad, spk.Priv), nil
}

// NewInitiatorSession is RatchetInitAlice: a fresh ratchet key pair, DHr = the peer's ratchet
// public key, and one root-KDF step to get the first sending chain.
func NewInitiatorSession(sk, ad, peerRatchetPub []byte) (*Session, error) {
	dhs, err := newX25519()
	if err != nil {
		return nil, err
	}
	out, err := x25519(dhs, peerRatchetPub)
	if err != nil {
		return nil, err
	}
	rk, cks := kdfRK(sk, out)
	return &Session{AD: clone(ad), RootKey: rk, DHSelf: dhs, DHRemote: clone(peerRatchetPub), SendCK: cks}, nil
}

// NewResponderSession is RatchetInitBob: RK = SK, our ratchet key = the SPK, no chains yet.
func NewResponderSession(sk, ad, selfRatchetPriv []byte) *Session {
	return &Session{AD: clone(ad), RootKey: clone(sk), DHSelf: clone(selfRatchetPriv)}
}

// messageAD builds the AEAD associated data for one message, length-prefixed so no two different
// (session AD, caller AD) pairs can produce the same bytes:
// "zalo-dr-1" ‖ len ‖ session AD ‖ len ‖ caller AD ‖ header. The caller AD is whatever the
// client binds (for mail: sending device → receiving device, cli mailAD); the header is in there
// as the spec requires, so tampering with dh/pn/n breaks the tag.
func (s *Session) messageAD(ad []byte, h Header) []byte {
	b := make([]byte, 0, len(drADLabel)+8+len(s.AD)+len(ad)+40)
	b = append(b, drADLabel...)
	b = binary.BigEndian.AppendUint32(b, uint32(len(s.AD)))
	b = append(b, s.AD...)
	b = binary.BigEndian.AppendUint32(b, uint32(len(ad)))
	b = append(b, ad...)
	return append(b, h.encode()...)
}

// Encrypt is RatchetEncrypt (spec §3.4): step the sending chain, use the message key once, and
// forget it. The returned Message carries the pending X3DH InitialMessage if we have not yet
// heard back from the peer.
func (s *Session) Encrypt(plaintext, ad []byte) (*Message, error) {
	if s.SendCK == nil {
		return nil, ErrNoSendChain
	}
	if s.Ns == math.MaxUint32 {
		return nil, ErrTooManySkipped
	}
	pub, err := x25519Pub(s.DHSelf)
	if err != nil {
		return nil, err
	}
	ck, mk := kdfCK(s.SendCK)
	h := Header{DH: pub, PN: s.PN, N: s.Ns}
	s.SendCK = ck
	s.Ns++
	m := &Message{Header: h, Ciphertext: Seal(mk, plaintext, s.messageAD(ad, h))}
	if s.Init != nil {
		init := *s.Init
		m.Init = &init
	}
	return m, nil
}

// Decrypt is RatchetDecrypt (spec §3.5). It works on a deep copy and commits only on success:
// the spec requires that a message failing authentication leaves the state untouched, otherwise
// one forged header could advance chains, burn skipped keys, or even trigger a bogus DH ratchet.
// On success, a pending InitialMessage is dropped: the peer has clearly set up its side.
func (s *Session) Decrypt(m *Message, ad []byte) ([]byte, error) {
	if m == nil || len(m.Header.DH) != 32 {
		return nil, ErrDecrypt
	}
	c := s.clone()
	pt, err := c.decrypt(m, ad)
	if err != nil {
		return nil, err
	}
	c.Init = nil
	*s = *c
	return pt, nil
}

// decrypt is the spec's algorithm on a scratch copy:
//  1. a stored skipped key for (dh, n)? use it and delete it;
//  2. a new ratchet public key? store the rest of the current receive chain up to pn, then
//     do a DH ratchet step;
//  3. same chain but n already passed (and not in skipped)? the key is gone: replay;
//  4. store keys up to n, derive the key for n, step the chain, decrypt.
func (s *Session) decrypt(m *Message, ad []byte) ([]byte, error) {
	h := m.Header
	fullAD := s.messageAD(ad, h)
	if mk, ok := s.takeSkipped(h.DH, h.N); ok {
		return Open(mk, m.Ciphertext, fullAD)
	}
	if !bytes.Equal(h.DH, s.DHRemote) {
		if err := s.skip(h.PN); err != nil {
			return nil, err
		}
		if err := s.dhRatchet(h.DH); err != nil {
			return nil, err
		}
	} else if h.N < s.Nr {
		return nil, ErrReplay
	}
	if err := s.skip(h.N); err != nil {
		return nil, err
	}
	ck, mk := kdfCK(s.RecvCK)
	s.RecvCK = ck
	s.Nr++
	return Open(mk, m.Ciphertext, fullAD)
}

// takeSkipped finds and REMOVES the stored key for (dh, n). Removal is the replay defence: the
// second copy of a message finds no key (E2EE.md §5 E1 break-it demo: comment out the removal
// and TestRatchetReplayRejected starts accepting replays).
func (s *Session) takeSkipped(dh []byte, n uint32) ([]byte, bool) {
	for i := range s.Skipped {
		k := s.Skipped[i]
		if k.N == n && bytes.Equal(k.DH, dh) {
			s.Skipped = append(s.Skipped[:i:i], s.Skipped[i+1:]...) // the E1 break-it line
			return k.MK, true
		}
	}
	return nil, false
}

// skip is SkipMessageKeys (spec §3.5): derive and store the keys of messages Nr..until-1 of the
// current receive chain so they can still be decrypted when they arrive late. MaxSkip refuses a
// header that asks for too many; MaxSkippedKeys evicts the oldest stored keys.
func (s *Session) skip(until uint32) error {
	if uint64(until) > uint64(s.Nr)+MaxSkip {
		return ErrTooManySkipped
	}
	if s.RecvCK == nil {
		return nil
	}
	for s.Nr < until {
		ck, mk := kdfCK(s.RecvCK)
		s.Skipped = append(s.Skipped, SkippedKey{DH: clone(s.DHRemote), N: s.Nr, MK: mk})
		s.RecvCK = ck
		s.Nr++
	}
	if over := len(s.Skipped) - MaxSkippedKeys; over > 0 {
		s.Skipped = append([]SkippedKey(nil), s.Skipped[over:]...)
	}
	return nil
}

// dhRatchet is DHRatchet (spec §3.5): the peer has a new ratchet key, so (1) derive our new
// RECEIVING chain from DH(our old key, their new key), (2) generate a brand-new key pair of our
// own, (3) derive our new SENDING chain from DH(our new key, their new key). Step (2) is the
// healing: fresh randomness an attacker who copied our state earlier does not have.
func (s *Session) dhRatchet(remote []byte) error {
	s.PN = s.Ns
	s.Ns = 0
	s.Nr = 0
	s.DHRemote = clone(remote)
	out, err := x25519(s.DHSelf, remote)
	if err != nil {
		return err
	}
	s.RootKey, s.RecvCK = kdfRK(s.RootKey, out)
	if s.DHSelf, err = newX25519(); err != nil {
		return err
	}
	if out, err = x25519(s.DHSelf, remote); err != nil {
		return err
	}
	s.RootKey, s.SendCK = kdfRK(s.RootKey, out)
	return nil
}

// clone deep-copies the session so Decrypt can roll back by simply discarding the copy.
func (s *Session) clone() *Session {
	c := *s
	c.AD, c.RootKey, c.DHSelf, c.DHRemote = clone(s.AD), clone(s.RootKey), clone(s.DHSelf), clone(s.DHRemote)
	c.SendCK, c.RecvCK = clone(s.SendCK), clone(s.RecvCK)
	if s.Skipped != nil {
		c.Skipped = make([]SkippedKey, len(s.Skipped))
		for i, k := range s.Skipped {
			c.Skipped[i] = SkippedKey{DH: clone(k.DH), N: k.N, MK: clone(k.MK)}
		}
	}
	if s.Init != nil {
		init := *s.Init
		c.Init = &init
	}
	return &c
}

// clone copies a byte slice, keeping nil as nil (so omitempty JSON fields stay omitted).
func clone(b []byte) []byte {
	if b == nil {
		return nil
	}
	return append([]byte(nil), b...)
}
