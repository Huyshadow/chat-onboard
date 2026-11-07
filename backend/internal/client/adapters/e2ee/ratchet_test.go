package e2ee

import (
	"encoding/json"
	"errors"
	"fmt"
	"testing"
)

var testAD = []byte("chat-e2ee/1|conv=1")

// enc encrypts text or fails the test.
func enc(t *testing.T, s *Session, text string) *Message {
	t.Helper()
	m, err := s.Encrypt([]byte(text), testAD)
	if err != nil {
		t.Fatalf("encrypt %q: %v", text, err)
	}
	return m
}

// dec decrypts m and checks it yields want.
func dec(t *testing.T, s *Session, m *Message, want string) {
	t.Helper()
	pt, err := s.Decrypt(m, testAD)
	if err != nil {
		t.Fatalf("decrypt %q: %v", want, err)
	}
	if string(pt) != want {
		t.Fatalf("decrypt: got %q, want %q", pt, want)
	}
}

// pair starts a session from alice to bob and returns alice's session plus a function that
// creates bob's session from any of alice's first messages (as the client would on receipt).
func pair(t *testing.T) (alice *Session, accept func(*Message) *Session) {
	t.Helper()
	a, b := newDevice(t), newDevice(t)
	opk := &b.opks[0]
	s, err := StartSession(a.id, b.id.Bundle(b.spk, opk))
	if err != nil {
		t.Fatal(err)
	}
	return s, func(m *Message) *Session {
		t.Helper()
		if m.Init == nil {
			t.Fatal("first message carries no X3DH InitialMessage")
		}
		bs, err := AcceptSession(b.id, b.spk, opk, *m.Init)
		if err != nil {
			t.Fatal(err)
		}
		return bs
	}
}

// jsonCopy round-trips a session through JSON: what the client's state file does, and what an
// attacker who steals the state file gets.
func jsonCopy(t *testing.T, s *Session) *Session {
	t.Helper()
	raw, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	var c Session
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	return &c
}

// TestRatchetRoundTrip pins the basic conversation: several turns in both directions with
// different message counts, the X3DH InitialMessage riding on alice's messages until bob has
// answered, the responder unable to send first, and a wrong-AD message neither decrypting nor
// disturbing the state.
func TestRatchetRoundTrip(t *testing.T) {
	alice, accept := pair(t)
	first := enc(t, alice, "a0")
	bob := accept(first)
	if _, err := bob.Encrypt([]byte("too early"), testAD); !errors.Is(err, ErrNoSendChain) {
		t.Fatalf("responder sent before receiving: err = %v", err)
	}
	dec(t, bob, first, "a0")
	for turn := range 6 {
		from, to, who := alice, bob, "a"
		if turn%2 == 0 {
			from, to, who = bob, alice, "b"
		}
		for i := range turn + 1 {
			text := fmt.Sprintf("%s%d-%d", who, turn, i)
			m := enc(t, from, text)
			if from == alice && turn > 0 && m.Init != nil {
				t.Fatal("alice still attaches the InitialMessage after bob replied")
			}
			if _, err := to.Decrypt(m, []byte("other conv")); !errors.Is(err, ErrDecrypt) {
				t.Fatalf("wrong AD: err = %v, want ErrDecrypt", err)
			}
			dec(t, to, m, text)
		}
	}
}

// TestRatchetOutOfOrder pins the skipped-key store: messages delivered 5,3,4,1,2 within one chain
// decrypt, and so do old-chain messages that arrive AFTER the sender's next DH ratchet step
// (header.pn makes the receiver store the rest of the old chain before stepping).
func TestRatchetOutOfOrder(t *testing.T) {
	alice, accept := pair(t)
	a := make([]*Message, 10)
	for i := 1; i <= 6; i++ {
		a[i] = enc(t, alice, fmt.Sprintf("a%d", i))
	}
	bob := accept(a[5])
	dec(t, bob, a[5], "a5")
	dec(t, bob, a[3], "a3")

	b1 := enc(t, bob, "b1")
	dec(t, alice, b1, "b1") // alice performs a DH ratchet step: a7.. use a new chain
	for i := 7; i <= 9; i++ {
		a[i] = enc(t, alice, fmt.Sprintf("a%d", i))
	}
	if a[9].Header.PN != 6 {
		t.Fatalf("pn = %d, want 6 (length of alice's previous chain)", a[9].Header.PN)
	}
	for _, i := range []int{9, 4, 7, 1, 6, 8, 2} {
		dec(t, bob, a[i], fmt.Sprintf("a%d", i))
	}
	if len(bob.Skipped) != 0 {
		t.Fatalf("%d skipped keys left after every message arrived", len(bob.Skipped))
	}

	// The same within one chain, in the order the task names: 5,3,4,1,2.
	b := make([]*Message, 6)
	for i := 1; i <= 5; i++ {
		b[i] = enc(t, bob, fmt.Sprintf("b%d", i))
	}
	for _, i := range []int{5, 3, 4, 1, 2} {
		dec(t, alice, b[i], fmt.Sprintf("b%d", i))
	}
}

// TestRatchetReplayRejected pins delete-after-use: a second copy of a message — in order, out of
// order (served from the skipped store), or from a chain the ratchet has moved past — is refused,
// and the refusal does not damage the session. E2EE.md's break-it demo: stop deleting the key in
// takeSkipped and the skipped-store replay below is accepted.
func TestRatchetReplayRejected(t *testing.T) {
	alice, accept := pair(t)
	a1, a2, a3 := enc(t, alice, "a1"), enc(t, alice, "a2"), enc(t, alice, "a3")
	bob := accept(a1)
	dec(t, bob, a1, "a1")
	if _, err := bob.Decrypt(a1, testAD); !errors.Is(err, ErrReplay) {
		t.Fatalf("in-order replay: err = %v, want ErrReplay", err)
	}
	dec(t, bob, a3, "a3")
	dec(t, bob, a2, "a2") // served from the skipped store, then deleted
	for _, m := range []*Message{a2, a3} {
		if _, err := bob.Decrypt(m, testAD); !errors.Is(err, ErrReplay) {
			t.Fatalf("replay n=%d: err = %v, want ErrReplay", m.Header.N, err)
		}
	}
	dec(t, alice, enc(t, bob, "b1"), "b1")
	dec(t, bob, enc(t, alice, "a4"), "a4") // bob has now moved to alice's next chain
	if _, err := bob.Decrypt(a2, testAD); err == nil {
		t.Fatal("replay from a superseded chain was accepted")
	}
	dec(t, bob, enc(t, alice, "a5"), "a5") // the failed replay left the state intact
}

// TestRatchetMaxSkip pins MAX_SKIP: a header that would make the receiver derive more than
// MaxSkip keys is refused without changing state (a forged n = huge is a DoS otherwise); exactly
// MaxSkip skipped keys is still fine, and the skipped messages remain decryptable.
func TestRatchetMaxSkip(t *testing.T) {
	alice, accept := pair(t)
	msgs := make([]*Message, MaxSkip+2)
	for i := range msgs {
		msgs[i] = enc(t, alice, fmt.Sprintf("a%d", i))
	}
	bob := accept(msgs[0])
	if _, err := bob.Decrypt(msgs[MaxSkip+1], testAD); !errors.Is(err, ErrTooManySkipped) {
		t.Fatalf("n = MaxSkip+1: err = %v, want ErrTooManySkipped", err)
	}
	if bob.Nr != 0 || len(bob.Skipped) != 0 || bob.RecvCK != nil {
		t.Fatal("refused message changed the session state")
	}
	dec(t, bob, msgs[MaxSkip], fmt.Sprintf("a%d", MaxSkip))
	if len(bob.Skipped) != MaxSkip {
		t.Fatalf("stored %d skipped keys, want %d", len(bob.Skipped), MaxSkip)
	}
	dec(t, bob, msgs[0], "a0")
	dec(t, bob, msgs[MaxSkip+1], fmt.Sprintf("a%d", MaxSkip+1))
}

// TestPostCompromiseHeals pins post-compromise security. Eve copies bob's whole session state
// (the state file) right after bob's DH step and then sees every ciphertext. She can follow along
// until bob's NEXT fresh ratchet key is used: one full DH round trip (bob sends with a key Eve
// never saw, alice answers to it). From then on Eve's copy cannot decrypt.
func TestPostCompromiseHeals(t *testing.T) {
	alice, accept := pair(t)
	a1 := enc(t, alice, "a1")
	bob := accept(a1)
	dec(t, bob, a1, "a1")
	eve := jsonCopy(t, bob)

	a2 := enc(t, alice, "a2")
	dec(t, bob, a2, "a2")
	dec(t, eve, a2, "a2") // the compromise is real

	dec(t, alice, enc(t, bob, "b1"), "b1") // b1 still uses the ratchet key Eve stole
	a3 := enc(t, alice, "a3")
	dec(t, bob, a3, "a3")
	dec(t, eve, a3, "a3") // so Eve can still follow alice's answer

	dec(t, alice, enc(t, bob, "b2"), "b2") // bob's fresh key from decrypting a3: Eve doesn't have it
	a4 := enc(t, alice, "a4")
	if _, err := eve.Decrypt(a4, testAD); err == nil {
		t.Fatal("Eve's stolen state still decrypts after a full DH round trip: no healing")
	}
	dec(t, bob, a4, "a4")
}

// TestForwardSecrecy pins forward secrecy: an attacker who steals bob's state AFTER messages were
// read cannot decrypt those old ciphertexts — neither from the current chain nor from a chain the
// DH ratchet has already replaced — because their keys were deleted and chain keys only move
// forward.
func TestForwardSecrecy(t *testing.T) {
	alice, accept := pair(t)
	old := []*Message{enc(t, alice, "a1"), enc(t, alice, "a2")}
	bob := accept(old[0])
	dec(t, bob, old[0], "a1")
	dec(t, bob, old[1], "a2")
	dec(t, alice, enc(t, bob, "b1"), "b1")
	recent := enc(t, alice, "a3")
	dec(t, bob, recent, "a3")

	thief := jsonCopy(t, bob)
	for _, m := range append(old, recent) {
		if _, err := thief.Decrypt(m, testAD); err == nil {
			t.Fatalf("stolen state decrypted an already-read message (n=%d)", m.Header.N)
		}
	}
}

// TestSessionSurvivesJSON pins that a Session is fully captured by its JSON (the client's state
// file): marshal both sides mid-conversation — with skipped keys and a pending InitialMessage
// outstanding — reload, and the conversation continues, late messages included.
func TestSessionSurvivesJSON(t *testing.T) {
	alice, accept := pair(t)
	a1, a2, a3 := enc(t, alice, "a1"), enc(t, alice, "a2"), enc(t, alice, "a3")
	bob := accept(a3)
	dec(t, bob, a3, "a3")
	alice, bob = jsonCopy(t, alice), jsonCopy(t, bob)
	if alice.Init == nil || len(bob.Skipped) != 2 {
		t.Fatalf("JSON lost state: init=%v skipped=%d", alice.Init, len(bob.Skipped))
	}
	dec(t, bob, a1, "a1")
	dec(t, alice, enc(t, bob, "b1"), "b1")
	alice, bob = jsonCopy(t, alice), jsonCopy(t, bob)
	dec(t, bob, enc(t, alice, "a4"), "a4")
	dec(t, bob, a2, "a2")
	dec(t, alice, enc(t, bob, "b2"), "b2")
}
