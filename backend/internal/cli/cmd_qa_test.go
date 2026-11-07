package cli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	appclient "github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/contract/proto"
)

// offlineClient is a Client with a real state file, no socket and its output captured.
func offlineClient(t *testing.T, dir string) (*Client, *bytes.Buffer) {
	t.Helper()
	sp := filepath.Join(dir, "alice-phone.json")
	st, err := LoadState(sp)
	if err != nil {
		t.Fatal(err)
	}
	out := &bytes.Buffer{}
	return &Client{opt: Options{User: "alice", Device: "phone", StatePath: sp, Out: out, Window: DefaultWindow},
		state: st, flights: map[int64]*convFlight{}}, out
}

// TestPrintReceiptFormat: a live RECEIPT and a SYNC snapshot share one line format; the line
// must carry the conv, the reader, and both the delivered and read watermarks, in that order.
func TestPrintReceiptFormat(t *testing.T) {
	c, out := offlineClient(t, t.TempDir())
	c.printReceipt(proto.ReceiptMsg{ConvID: 7, User: "bob", DeliveredSeq: 5, ReadSeq: 3})
	if got, want := out.String(), "✓✓ conv 7: bob has #5, read #3\n"; got != want {
		t.Fatalf("receipt line = %q, want %q", got, want)
	}
}

// TestSendBatchOfflineSavesAll: 3 messages typed while offline must all be in the saved outbox
// file with consecutive dev_seq, so a restart still sends every one of them.
func TestSendBatchOfflineSavesAll(t *testing.T) {
	dir := t.TempDir()
	c, out := offlineClient(t, dir)
	c.sendBatch(4, nil) // empty batch must be a no-op, not a save or a print
	if out.Len() != 0 {
		t.Fatalf("empty batch printed %q", out.String())
	}
	msgs := []proto.SendMsg{newSend(4), newSend(4), newSend(4)}
	for i := range msgs {
		msgs[i].Body = fmt.Sprintf("m%d", i)
	}
	c.sendBatch(4, msgs)
	if !strings.Contains(out.String(), "offline: 3 messages saved") {
		t.Fatalf("offline notice missing: %q", out.String())
	}
	reloaded, err := LoadState(filepath.Join(dir, "alice-phone.json"))
	if err != nil {
		t.Fatal(err)
	}
	p := reloaded.Pending(4)
	if len(p) != 3 {
		t.Fatalf("reloaded outbox has %d messages, want 3", len(p))
	}
	for i, m := range p {
		if m.Body != fmt.Sprintf("m%d", i) || m.DevSeq != int64(i+1) {
			t.Fatalf("outbox[%d] = %+v, want body m%d dev_seq %d", i, m, i, i+1)
		}
	}
	if c.last == nil || c.last.ClientMsgID != msgs[2].ClientMsgID {
		t.Fatal("resend target is not the last message of the batch")
	}
}

// TestBurstCommandWritesWholeWindow: online, `burst` goes through sendBatch and pump, so the CS
// sees the first Window messages in dev_seq order; losing one of them would stall the sliding
// window forever.
func TestBurstCommandWritesWholeWindow(t *testing.T) {
	f := startFakeCS(t)
	w := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"), window(3))
	<-f.conns
	fmt.Fprintln(w, "burst 9 5")
	for i := int64(1); i <= 3; i++ {
		m := f.nextSend(t)
		if m.ConvID != 9 || m.DevSeq != i {
			t.Fatalf("send %d = %+v, want conv 9 dev_seq %d", i, m, i)
		}
	}
	f.noSend(t) // window of 3 holds the other two back
}

// TestStartCryptoLoadsKeysOrReportsWhy: with a live key directory the client ends up with a
// Crypto (E2EE usable); with a dead one it must say "E2EE unavailable" and stay without one,
// not panic or block the plain conversations.
func TestStartCryptoLoadsKeysOrReportsWhy(t *testing.T) {
	s := startE2E(t)
	c, out := offlineClient(t, t.TempDir())
	c.startCrypto(s.url)
	if c.cryptoOrNil() == nil {
		t.Fatalf("no Crypto after startCrypto: %q", out.String())
	}
	c.cryptoOrNil().Close()

	c2, out2 := offlineClient(t, t.TempDir())
	c2.startCrypto("http://127.0.0.1:1")
	if c2.cryptoOrNil() != nil || !strings.Contains(out2.String(), "E2EE unavailable") {
		t.Fatalf("dead directory: crypto=%v out=%q", c2.cryptoOrNil(), out2.String())
	}
}

// TestEnableAndModeRoundTrip: Enable must flip the conversation to E2EE for this device
// immediately (not after the 2s mode cache expires) and Mode must report the seq it began at,
// which flagPlaintext uses to call out unsealed messages.
func TestEnableAndModeRoundTrip(t *testing.T) {
	ctx := context.Background()
	s := startE2E(t)
	alice := s.device(t, "alice", "phone")
	if _, on, err := alice.Mode(ctx, 2); err != nil || on {
		t.Fatalf("fresh conv: on=%v err=%v", on, err)
	}
	since, err := alice.Enable(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	gotSince, on, err := alice.Mode(ctx, 2)
	if err != nil || !on || gotSince != since {
		t.Fatalf("after Enable: since=%d on=%v err=%v, want since %d on", gotSince, on, err, since)
	}
}

// TestE2EECommand: the e2ee and verify commands report the right thing for each state: not
// ready, bad usage, enabled, a safety number, a pin, and unknown peer.
func TestE2EECommand(t *testing.T) {
	s := startE2E(t)
	c, out := offlineClient(t, t.TempDir())
	c.e2eeCommand([]string{"e2ee", "1"})
	if !strings.Contains(out.String(), "E2EE not ready") {
		t.Fatalf("no-crypto output: %q", out.String())
	}
	s.device(t, "bob", "pc")
	c.startCrypto(s.url)
	defer c.cryptoOrNil().Close()

	run := func(f ...string) string {
		out.Reset()
		c.e2eeCommand(f)
		return out.String()
	}
	if got := run("e2ee", "zero"); !strings.Contains(got, "usage: e2ee <conv>") {
		t.Fatalf("bad conv: %q", got)
	}
	if got := run("e2ee", "-4"); !strings.Contains(got, "usage:") {
		t.Fatalf("negative conv: %q", got)
	}
	if got := run("e2ee", "1"); !strings.Contains(got, "conv 1 is end-to-end encrypted from #") {
		t.Fatalf("enable: %q", got)
	}
	if _, on, _ := s.st.E2EESince(context.Background(), 1); !on {
		t.Fatal("e2ee 1 did not switch the conversation on in the server")
	}
	if got := run("verify", "bob"); !strings.Contains(got, "safety number with bob:") || strings.Contains(got, "CHANGED") {
		t.Fatalf("verify: %q", got)
	}
	if got := run("verify", "bob", "ok"); !strings.Contains(got, "bob's devices pinned") {
		t.Fatalf("verify ok: %q", got)
	}
	s.device(t, "bob", "ghost")
	if got := run("verify", "bob"); !strings.Contains(got, "CHANGED") {
		t.Fatalf("a new device after pinning was not flagged: %q", got)
	}
	if got := run("verify"); !strings.Contains(got, "usage: e2ee <conv> | verify") {
		t.Fatalf("verify without peer: %q", got)
	}
}

// TestOpenSealedRendersTextFileAndFailures: what the user reads for a sealed message: the text
// with a lock, the hidden file name/size/type, a notice when this device has no keys, and a
// "can't decrypt" line (not a crash, not garbage) for a message sealed for someone else.
func TestOpenSealedRendersTextFileAndFailures(t *testing.T) {
	ctx := context.Background()
	s := startE2E(t)
	s.st.EnableE2EE(ctx, 1)
	bobKeys := s.device(t, "bob", "pc")
	alice := s.device(t, "alice", "phone")
	pt := []byte(`{"t":"xem cái này","f":{"name":"menu.pdf","mime":"application/pdf","size":42}}`)
	sealed, err := alice.Seal(ctx, 1, pt)
	if err != nil {
		t.Fatal(err)
	}
	var ack proto.AckMsg
	s.post(t, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "x1", Sealed: sealed}, &ack)
	msgs := s.sync(t, "bob", 1)

	bob, _ := offlineClient(t, t.TempDir())
	if got := bob.openSealed(msgs[0]); !strings.Contains(got, "no keys yet") {
		t.Fatalf("keyless device: %q", got)
	}
	bob.crypto = bobKeys
	got := bob.openSealed(msgs[0])
	if want := "🔒 xem cái này 📎 menu.pdf (42 bytes, application/pdf, encrypted)"; got != want {
		t.Fatalf("openSealed = %q, want %q", got, want)
	}

	plainSealed, _ := alice.Seal(ctx, 1, []byte("not json"))
	s.post(t, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "x2", Sealed: plainSealed}, nil)
	msgs = s.sync(t, "bob", 1)
	if got := bob.openSealed(msgs[1]); got != "🔒 not json" {
		t.Fatalf("non-JSON plaintext: %q", got)
	}

	eve := s.device(t, "eve", "pc") // not a member: never receives alice's sender key
	bob.crypto = eve
	if got := bob.openSealed(msgs[0]); !strings.HasPrefix(got, "🔒 (can't decrypt:") {
		t.Fatalf("non-member read the message: %q", got)
	}
}

// TestSendFileGuards: `file` without a media service, or with an upload that fails, must tell
// the user and queue nothing (a message referencing a file that never arrived would 404 for
// everyone).
func TestSendFileGuards(t *testing.T) {
	c, out := offlineClient(t, t.TempDir())
	c.sendFile(1, "x.txt", "")
	if !strings.Contains(out.String(), "no media service") || len(c.state.Pending(1)) != 0 {
		t.Fatalf("no media: %q", out.String())
	}
	out.Reset()
	c.media = "http://127.0.0.1:1"
	c.sendFile(1, filepath.Join(t.TempDir(), "missing.txt"), "")
	if !strings.Contains(out.String(), "upload failed") || len(c.state.Pending(1)) != 0 {
		t.Fatalf("failed upload: %q pending=%d", out.String(), len(c.state.Pending(1)))
	}
}

// TestSendFilePlainReferencesUpload: in a plain conversation the SEND carries only the
// attachment reference (media id, name, size) plus the caption; the bytes go over HTTP.
func TestSendFilePlainReferencesUpload(t *testing.T) {
	s := startE2E(t)
	c, _ := offlineClient(t, t.TempDir())
	c.media = s.url
	p := filepath.Join(t.TempDir(), "note.txt")
	os.WriteFile(p, []byte("hello file"), 0o644)
	c.sendFile(2, p, "caption")
	pend := c.state.Pending(2)
	if len(pend) != 1 || pend[0].Body != "caption" || pend[0].Attachment == nil ||
		pend[0].Attachment.Name != "note.txt" || pend[0].Attachment.Size != 10 || len(pend[0].Sealed) != 0 {
		t.Fatalf("queued = %+v", pend)
	}
}

// TestSendSealedFileHidesNameAndBytes (via sendFile): in an E2EE conversation the queued SEND has
// an empty body, a sealed payload, and an attachment whose server-visible blob is ciphertext
// under a meaningless name; the receiver still learns the real name and recovers the key.
func TestSendSealedFileHidesNameAndBytes(t *testing.T) {
	ctx := context.Background()
	s := startE2E(t)
	s.st.EnableE2EE(ctx, 1)
	bobKeys := s.device(t, "bob", "pc")
	dir := t.TempDir()
	c, out := offlineClient(t, dir)
	c.startCrypto(s.url)
	defer c.cryptoOrNil().Close()
	c.media = s.url
	secret := "TOP-SECRET-CONTENT-" + strings.Repeat("z", 100)
	p := filepath.Join(t.TempDir(), "plan.txt")
	os.WriteFile(p, []byte(secret), 0o644)

	c.sendFile(1, p, "đọc đi")
	pend := c.state.Pending(1)
	if len(pend) != 1 {
		t.Fatalf("pending = %d, out=%q", len(pend), out.String())
	}
	m := pend[0]
	if m.Body != "" || len(m.Sealed) == 0 || m.Attachment == nil || m.Attachment.Name == "plan.txt" {
		t.Fatalf("leaky message: %+v", m)
	}
	if left, _ := filepath.Glob(filepath.Join(dir, "sealed-*.bin")); len(left) != 0 {
		t.Fatalf("temp ciphertext left behind: %v", left)
	}
	files, _ := filepath.Glob(filepath.Join(s.mediaDir, "*"))
	for _, f := range files {
		if b, _ := os.ReadFile(f); bytes.Contains(b, []byte("TOP-SECRET")) {
			t.Fatalf("server stored plaintext in %s", f)
		}
	}
	if code := s.post(t, "/send", "alice", "phone", m, nil); code != 200 {
		t.Fatalf("send = %d", code)
	}
	bob, _ := offlineClient(t, t.TempDir())
	bob.crypto = bobKeys
	got := bob.openSealed(s.sync(t, "bob", 1)[0])
	if want := fmt.Sprintf("🔒 đọc đi 📎 plan.txt (%d bytes, text/plain", len(secret)); !strings.HasPrefix(got, want) {
		t.Fatalf("bob sees %q, want prefix %q", got, want)
	}
}

// TestSendSealedFileReportsUnreadableSource: a file that can't be read must not upload anything
// or queue a message.
func TestSendSealedFileReportsUnreadableSource(t *testing.T) {
	s := startE2E(t)
	c, out := offlineClient(t, t.TempDir())
	c.startCrypto(s.url)
	defer c.cryptoOrNil().Close()
	c.sendSealedFile(c.cryptoOrNil(), s.url, 1, filepath.Join(t.TempDir(), "nope"), "")
	if !strings.Contains(out.String(), "could not encrypt") || len(c.state.Pending(1)) != 0 {
		t.Fatalf("out=%q", out.String())
	}
}

// fakeCrypto answers like a device whose key directory is down: conv 1 was seen encrypted, no other
// conversation was, no mode lookup works and nothing can be sealed.
type fakeCrypto struct{ appclient.Crypto }

func (fakeCrypto) WasE2EE(conv int64) bool { return conv == 1 }
func (fakeCrypto) IsE2EE(context.Context, int64) (bool, error) {
	return false, errors.New("key directory down")
}
func (fakeCrypto) Seal(context.Context, int64, []byte) ([]byte, error) {
	return nil, errors.New("key directory down")
}

// TestSendSurvivesADeadKeyDirectory (found by e2e drill 5 on this branch): the core that serves
// /keys froze mid-burst, the mode lookup timed out, and sealIfE2EE refused the message, which
// was then never queued: one of 200 typed messages vanished and the burst still "completed".
// Typed input must never be lost. A conversation never seen encrypted goes out plain (the server
// refuses plaintext in an E2EE conversation, so that stays safe); one known to be encrypted is
// retried, never downgraded, and only reported failed after the retries.
func TestSendSurvivesADeadKeyDirectory(t *testing.T) {
	c := &Client{opt: Options{User: "alice", Device: "phone", Out: io.Discard}, crypto: fakeCrypto{}, flights: map[int64]*convFlight{}}
	defer func(old time.Duration) { sealRetryMax = old }(sealRetryMax)
	sealRetryMax = 300 * time.Millisecond

	plain := newSend(2)
	plain.Body = "conv 2 was never encrypted"
	if !c.sealIfE2EE(&plain, sealedContent{Text: plain.Body}) || plain.Body == "" || len(plain.Sealed) != 0 {
		t.Fatalf("a plain conversation's message was refused or altered while the directory was down: %+v", plain)
	}
	secret := newSend(1)
	secret.Body = "must never go out in clear"
	if c.sealIfE2EE(&secret, sealedContent{Text: secret.Body}) {
		t.Fatalf("an E2EE conversation's message went out although it could not be sealed: %+v", secret)
	}
}
