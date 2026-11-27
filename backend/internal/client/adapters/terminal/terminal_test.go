package terminal

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/client/adapters/cryptosession"
	"github.com/huydang/backend/internal/client/adapters/filesystem"
	appclient "github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/testenv/e2estack"
)

// rig is an offline client: a real state file, no socket, its output captured.
type rig struct {
	eng   *appclient.Engine
	st    *appclient.State
	files *Files
	repl  *Repl
	out   *bytes.Buffer
	media string
}

func offlineRig(t *testing.T, dir string) *rig {
	t.Helper()
	sp := filepath.Join(dir, "alice-phone.json")
	st, err := appclient.LoadState(filesystem.NewFileStateStore(sp))
	if err != nil {
		t.Fatal(err)
	}
	r := &rig{st: st, out: &bytes.Buffer{}}
	term := New(r.out)
	r.eng = appclient.NewEngine(st, offline{}, term, nil, appclient.EngineOptions{User: "alice", Device: "phone"})
	r.files = &Files{Eng: r.eng, Out: term, Media: func() string { return r.media }, User: "alice", Device: "phone", TempDir: dir}
	r.repl = &Repl{Out: term, Eng: r.eng, Files: r.files}
	return r
}

// offline is a Commands with no socket.
type offline struct{}

func (offline) Send(appclient.PendingMessage) error               { return fmt.Errorf("offline") }
func (offline) SendBatch(int64, []appclient.PendingMessage) error { return fmt.Errorf("offline") }
func (offline) Difference(int64, bool) error                      { return fmt.Errorf("offline") }
func (offline) History(int64) error                               { return fmt.Errorf("offline") }
func (offline) Delivered(int64, int64) error                      { return fmt.Errorf("offline") }
func (offline) Read(int64, int64) error                           { return fmt.Errorf("offline") }

// startCrypto loads the keys the way the composition root does.
func (r *rig) startCrypto(t *testing.T, base string) {
	t.Helper()
	cr, err := cryptosession.NewCrypto(context.Background(), base, "alice", "phone", "", filepath.Join(r.files.TempDir, "alice-phone.json"))
	if err != nil {
		t.Fatal(err)
	}
	r.eng.SetCrypto(cr)
}

// TestPrintReceiptFormat: a live RECEIPT and a SYNC snapshot share one line format; the line
// must carry the conv, the reader, and both the delivered and read watermarks, in that order.
func TestPrintReceiptFormat(t *testing.T) {
	r := offlineRig(t, t.TempDir())
	New(r.out).Receipt(chat.ReceiptState{ConvID: 7, User: "bob", DeliveredSeq: 5, ReadSeq: 3})
	if got, want := r.out.String(), "✓✓ conv 7: bob has #5, read #3\n"; got != want {
		t.Fatalf("receipt line = %q, want %q", got, want)
	}
}

// TestRender: a recall names what it withdrew; a recalled original never shows old text.
func TestRender(t *testing.T) {
	base := chat.Message{ConvID: 1, ServerID: 3, Sender: "alice", SenderDevice: "phone"}
	ev, orig, plain := base, base, base
	ev.Kind, ev.RefSeq = proto.KindRecall, 1
	orig.Recalled = true
	plain.Body = "hi"
	for m, want := range map[*chat.Message]string{
		&ev:    "[conv 1 #3] alice@phone: ↩ recalled #1",
		&orig:  "[conv 1 #3] alice@phone: (message recalled)",
		&plain: "[conv 1 #3] alice@phone: hi",
	} {
		if got := render(*m, m.Body); got != want {
			t.Errorf("render = %q, want %q", got, want)
		}
	}
}

// TestE2EECommand: the e2ee and verify commands report the right thing for each state: not
// ready, bad usage, enabled, a safety number, a pin, and unknown peer.
func TestE2EECommand(t *testing.T) {
	s := e2estack.Start(t)
	c := offlineRig(t, t.TempDir())
	c.repl.e2eeCommand([]string{"e2ee", "1"})
	if !strings.Contains(c.out.String(), "E2EE not ready") {
		t.Fatalf("no-crypto output: %q", c.out.String())
	}
	s.Device(t, "bob", "pc")
	c.startCrypto(t, s.URL)
	defer c.eng.Crypto().Close()

	run := func(f ...string) string {
		c.out.Reset()
		c.repl.e2eeCommand(f)
		return c.out.String()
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
	if _, on, _ := s.St.E2EESince(context.Background(), 1); !on {
		t.Fatal("e2ee 1 did not switch the conversation on in the server")
	}
	if got := run("verify", "bob"); !strings.Contains(got, "safety number with bob:") || strings.Contains(got, "CHANGED") {
		t.Fatalf("verify: %q", got)
	}
	if got := run("verify", "bob", "ok"); !strings.Contains(got, "bob's devices pinned") {
		t.Fatalf("verify ok: %q", got)
	}
	s.Device(t, "bob", "ghost")
	if got := run("verify", "bob"); !strings.Contains(got, "CHANGED") {
		t.Fatalf("a new device after pinning was not flagged: %q", got)
	}
	if got := run("verify"); !strings.Contains(got, "usage: e2ee <conv> | verify") {
		t.Fatalf("verify without peer: %q", got)
	}
}

// TestSendFileGuards: `file` without a media service, or with an upload that fails, must tell
// the user and queue nothing (a message referencing a file that never arrived would 404 for
// everyone).
func TestSendFileGuards(t *testing.T) {
	c := offlineRig(t, t.TempDir())
	c.files.Send(1, "x.txt", "")
	if !strings.Contains(c.out.String(), "no media service") || len(c.st.Pending(1)) != 0 {
		t.Fatalf("no media: %q", c.out.String())
	}
	c.out.Reset()
	c.media = "http://127.0.0.1:1"
	c.files.Send(1, filepath.Join(t.TempDir(), "missing.txt"), "")
	if !strings.Contains(c.out.String(), "upload failed") || len(c.st.Pending(1)) != 0 {
		t.Fatalf("failed upload: %q pending=%d", c.out.String(), len(c.st.Pending(1)))
	}
}

// TestSendFilePlainReferencesUpload: in a plain conversation the SEND carries only the
// attachment reference (media id, name, size) plus the caption; the bytes go over HTTP.
func TestSendFilePlainReferencesUpload(t *testing.T) {
	s := e2estack.Start(t)
	c := offlineRig(t, t.TempDir())
	c.media = s.URL
	p := filepath.Join(t.TempDir(), "note.txt")
	os.WriteFile(p, []byte("hello file"), 0o644)
	c.files.Send(2, p, "caption")
	pend := c.st.Pending(2)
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
	s := e2estack.Start(t)
	s.St.EnableE2EE(ctx, 1)
	bobKeys := s.Device(t, "bob", "pc")
	dir := t.TempDir()
	c := offlineRig(t, dir)
	c.startCrypto(t, s.URL)
	defer c.eng.Crypto().Close()
	c.media = s.URL
	secret := "TOP-SECRET-CONTENT-" + strings.Repeat("z", 100)
	p := filepath.Join(t.TempDir(), "plan.txt")
	os.WriteFile(p, []byte(secret), 0o644)

	c.files.Send(1, p, "đọc đi")
	pend := c.st.Pending(1)
	if len(pend) != 1 {
		t.Fatalf("pending = %d, out=%q", len(pend), c.out.String())
	}
	m := pend[0]
	if m.Body != "" || len(m.Sealed) == 0 || m.Attachment == nil || m.Attachment.Name == "plan.txt" {
		t.Fatalf("leaky message: %+v", m)
	}
	if left, _ := filepath.Glob(filepath.Join(dir, "sealed-*.bin")); len(left) != 0 {
		t.Fatalf("temp ciphertext left behind: %v", left)
	}
	files, _ := filepath.Glob(filepath.Join(s.MediaDir, "*"))
	for _, f := range files {
		if b, _ := os.ReadFile(f); bytes.Contains(b, []byte("TOP-SECRET")) {
			t.Fatalf("server stored plaintext in %s", f)
		}
	}
	wire := proto.SendBatchMsg{ConvID: m.ConvID, Items: []proto.SendItem{{ClientMsgID: m.ClientMsgID, Body: m.Body, Sealed: m.Sealed,
		Attachment: &proto.Attachment{MediaID: m.Attachment.MediaID, Name: m.Attachment.Name, Size: m.Attachment.Size, Mime: m.Attachment.Mime, SHA256: m.Attachment.SHA256}}}}
	var ack proto.AckBatchMsg
	if code := s.Post(t, "/send_batch", "alice", "phone", wire, &ack); code != 200 || len(ack.Items) != 1 || ack.Items[0].Status != proto.AckOK {
		t.Fatalf("send = %d %+v", code, ack)
	}
	pt, err := bobKeys.Open(ctx, e2estack.AsChat(s.History(t, "bob", 1)[0]))
	if err != nil {
		t.Fatal(err)
	}
	var sc appclient.SealedContent
	if err := json.Unmarshal(pt, &sc); err != nil {
		t.Fatal(err)
	}
	if sc.Text != "đọc đi" || sc.File == nil || sc.File.Name != "plan.txt" || sc.File.Size != int64(len(secret)) || !strings.HasPrefix(sc.File.Mime, "text/plain") {
		t.Fatalf("bob sees %+v (file %+v), want the caption and plan.txt, %d bytes, text/plain", sc, sc.File, len(secret))
	}
}

// TestSendSealedFileReportsUnreadableSource: a file that can't be read must not upload anything
// or queue a message.
func TestSendSealedFileReportsUnreadableSource(t *testing.T) {
	s := e2estack.Start(t)
	c := offlineRig(t, t.TempDir())
	c.startCrypto(t, s.URL)
	defer c.eng.Crypto().Close()
	c.files.sendSealed(s.URL, 1, filepath.Join(t.TempDir(), "nope"), "")
	if !strings.Contains(c.out.String(), "could not encrypt") || len(c.st.Pending(1)) != 0 {
		t.Fatalf("out=%q", c.out.String())
	}
}
