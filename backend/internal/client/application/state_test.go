package application

import (
	"testing"

	"github.com/huydang/backend/internal/domain/chat"
)

// memStore is an in-memory StateStore: the application tests exercise the rules, not the file.
type memStore struct {
	snap          StateSnapshot
	saves, lazies int
}

func (m *memStore) Load() (StateSnapshot, error) { return m.snap, nil }
func (m *memStore) Save(s StateSnapshot) error   { m.snap = s; m.saves++; return nil }
func (m *memStore) SaveLazy(s StateSnapshot) error {
	m.snap = s
	m.lazies++
	return nil
}

// TestVerdictString: a test failure or log that prints a Verdict must name it; an out-of-order
// constant would print the wrong word and hide which branch of the cursor logic ran.
func TestVerdictString(t *testing.T) {
	for v, want := range map[Verdict]string{Next: "Next", Duplicate: "Duplicate", Gap: "Gap"} {
		if v.String() != want {
			t.Fatalf("Verdict(%d).String() = %q, want %q", int(v), v.String(), want)
		}
	}
}

// TestApplyVerdicts pins the client's three cases for an incoming seq: the next one (show
// it), an old one (a redelivery; drop it), or a jump (we missed something; SYNC).
func TestApplyVerdicts(t *testing.T) {
	st, err := LoadState(&memStore{})
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		seq  int64
		want Verdict
	}{{1, Next}, {1, Duplicate}, {2, Next}, {5, Gap}, {3, Next}}
	for _, c := range cases {
		if got := st.Apply(1, c.seq); got != c.want {
			t.Fatalf("Apply(seq %d) = %v, want %v", c.seq, got, c.want)
		}
	}
	if st.Cursor(1) != 3 {
		t.Fatalf("cursor = %d, want 3 (a gap must not advance it)", st.Cursor(1))
	}
}

// TestSaveLoad: the sync cursor survives a restart, which is what makes reconnect a small
// SYNC instead of downloading the whole history again.
func TestSaveLoad(t *testing.T) {
	store := &memStore{}
	st, _ := LoadState(store)
	st.Apply(7, 1)
	st.Apply(7, 2)
	if err := st.Save(); err != nil {
		t.Fatal(err)
	}
	again, err := LoadState(store)
	if err != nil {
		t.Fatal(err)
	}
	if again.Cursor(7) != 2 {
		t.Fatalf("cursor after reload = %d, want 2", again.Cursor(7))
	}
}

// TestOutboxHeadsPerConv: the outbox is FIFO per conversation. Heads returns the oldest
// unsent message of each conversation, in the order those conversations were first used.
func TestOutboxHeadsPerConv(t *testing.T) {
	st, _ := LoadState(&memStore{})
	st.Enqueue(PendingMessage{ConvID: 1, ClientMsgID: "a"})
	st.Enqueue(PendingMessage{ConvID: 2, ClientMsgID: "b"})
	st.Enqueue(PendingMessage{ConvID: 1, ClientMsgID: "c"})

	if h, ok := st.Head(1); !ok || h.ClientMsgID != "a" {
		t.Fatalf("Head(1) = %+v %v, want a", h, ok)
	}
	if !st.Ack("a") {
		t.Fatal("Ack(a) = false")
	}
	if st.Ack("a") {
		t.Fatal("second Ack(a) should report nothing removed")
	}
	if h, _ := st.Head(1); h.ClientMsgID != "c" {
		t.Fatalf("after ack, Head(1) = %+v, want c", h)
	}
	if convs := st.PendingConvs(); len(convs) != 2 || convs[0] != 2 || convs[1] != 1 {
		t.Fatalf("PendingConvs = %v, want [2 1]", convs)
	}
}

// TestOutboxSurvivesRestart: the whole point of persisting it. Quit with a pending message,
// start again, and it is still there with the SAME client_msg_id (so a resend is deduped).
func TestOutboxSurvivesRestart(t *testing.T) {
	store := &memStore{}
	st, _ := LoadState(store)
	st.Enqueue(PendingMessage{ConvID: 1, ClientMsgID: "keep-me", Body: "hi"})
	if err := st.Save(); err != nil {
		t.Fatal(err)
	}
	again, _ := LoadState(store)
	if h, ok := again.Head(1); !ok || h.ClientMsgID != "keep-me" || h.Body != "hi" {
		t.Fatalf("after reload Head(1) = %+v %v", h, ok)
	}
}

// TestAmbiguousAckRetryReusesCiphertext: an ACK can be lost after the server committed the message.
// The retry after a restart must carry the same ciphertext and client_msg_id, or the server would
// see two different messages (and a sealed one would be encrypted twice, E2EE.md §3).
func TestAmbiguousAckRetryReusesCiphertext(t *testing.T) {
	store := &memStore{}
	st, err := LoadState(store)
	if err != nil {
		t.Fatal(err)
	}
	sealed := []byte{0, 1, 0xff, 0x7f}
	first := st.Enqueue(PendingMessage{ConvID: 5, ClientMsgID: "sealed-1", Sealed: sealed,
		Attachment: &chat.Attachment{MediaID: "m", Name: "n", Size: 1, Mime: "x/y", SHA256: "h"}})
	if err := st.Save(); err != nil {
		t.Fatal(err)
	}
	// The process dies here: the frame may or may not have reached the server, no ACK was seen.
	again, err := LoadState(store)
	if err != nil {
		t.Fatal(err)
	}
	head, ok := again.Head(5)
	if !ok {
		t.Fatal("no pending message after reload")
	}
	if string(head.Sealed) != string(sealed) || head.ClientMsgID != "sealed-1" {
		t.Fatalf("retry head = %+v, want the same ciphertext %v and client_msg_id sealed-1", head, sealed)
	}
	if head.DevSeq != first.DevSeq || head.Inc != first.Inc || head.Inc != again.Inc {
		t.Fatalf("retry dev_seq/inc = %d/%q, want %d/%q (same incarnation, same number)", head.DevSeq, head.Inc, first.DevSeq, first.Inc)
	}
	if head.Attachment == nil || head.Attachment.MediaID != "m" {
		t.Fatalf("attachment lost on reload: %+v", head.Attachment)
	}
}
