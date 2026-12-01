// Package terminal is the reference client's user interface: it reads commands from a line-based
// input, turns them into engine calls, and prints what the engine reports.
package terminal

import (
	"fmt"
	"io"
	"sync"

	"github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/domain/chat"
)

// Terminal writes the engine's output, one line at a time, under a lock so lines from the network
// goroutine and the stdin goroutine never interleave. It implements application.Output.
type Terminal struct {
	mu sync.Mutex
	w  io.Writer
}

var _ application.Output = (*Terminal)(nil)

// New writes to w.
func New(w io.Writer) *Terminal { return &Terminal{w: w} }

// Printf writes one line.
func (t *Terminal) Printf(format string, args ...any) {
	t.mu.Lock()
	defer t.mu.Unlock()
	fmt.Fprintf(t.w, format+"\n", args...)
}

// Message prints one chat message; text is the body to show (see application.Output).
func (t *Terminal) Message(m chat.Message, text string) { t.Printf("%s", render(m, text)) }

// Receipt shows one receipt, live (RECEIPT) or from a SYNC snapshot, in one format.
func (t *Terminal) Receipt(rc chat.ReceiptState) {
	t.Printf("✓✓ conv %d: %s has #%d, read #%d", rc.ConvID, rc.User, rc.DeliveredSeq, rc.ReadSeq)
}

// render prints one message line. A recall event names what it withdrew; a recalled original
// (seen in a SYNC after the fact) shows a placeholder, never its old text.
func render(m chat.Message, text string) string {
	head := fmt.Sprintf("[conv %d #%d] %s@%s: ", m.ConvID, m.ServerID, m.Sender, m.SenderDevice)
	switch {
	case m.Kind == application.KindRecall:
		return head + fmt.Sprintf("↩ recalled #%d", m.RefSeq)
	case m.Recalled:
		return head + "(message recalled)"
	}
	return head + text + describe(m.Attachment)
}

// describe renders an attachment as a suffix on a printed message, with the id you need to
// download it (curl -H 'X-Chat-User: …' -H 'X-Chat-Device: …' <media>/media/<id>).
func describe(a *chat.Attachment) string {
	if a == nil {
		return ""
	}
	return fmt.Sprintf(" 📎 %s (%d bytes, %s) media_id=%s", a.Name, a.Size, a.Mime, a.MediaID)
}
