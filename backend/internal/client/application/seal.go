package application

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
)

// SealedContent is the plaintext inside a sealed message: the text and, for a file, everything
// the server used to see in the attachment (name, type, size, hash) plus the key that opens it.
type SealedContent struct {
	Text string      `json:"t"`
	File *SealedFile `json:"f,omitempty"`
}

// SealedFile describes an encrypted upload. The server's own record of it says only
// "application/octet-stream" under a random name.
type SealedFile struct {
	Key    []byte `json:"key"`
	Name   string `json:"name"`
	Mime   string `json:"mime"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"` // of the plaintext, so the receiver can check what it decrypted
}

// sealRetryMax bounds how long sealIfE2EE keeps retrying an encrypted conversation whose key
// directory doesn't answer. A variable so a test can shrink it.
var sealRetryMax = 30 * time.Second

// sealIfE2EE seals content for conv when the conversation is end-to-end encrypted, filling
// m.Sealed and clearing m.Body. It encrypts BEFORE the message enters the outbox, so retries
// resend these exact bytes (E2EE.md §3, "encrypt exactly once").
//
// Typed input is never silently lost (e2e drill 5 caught the first version dropping one message
// of a burst when the core serving /keys froze):
//   - mode unknown (directory down) and the conversation never seen encrypted → send it plain.
//     The server refuses plaintext in an E2EE conversation, so the worst case is a visible
//     "dropped … bad_request", never plaintext stored where members expect privacy;
//   - conversation known to be encrypted (it can't go back) → retry with backoff, and never
//     downgrade to plaintext. After sealRetryMax it reports the text as NOT sent (ok=false).
func (e *Engine) sealIfE2EE(m *PendingMessage, content SealedContent) bool {
	cr := e.Crypto()
	if cr == nil {
		return true // no keys yet: the server refuses plaintext in an E2EE conversation anyway
	}
	pt, _ := json.Marshal(content)
	start := time.Now()
	for wait := 200 * time.Millisecond; ; wait = min(2*wait, 5*time.Second) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		on, err := cr.IsE2EE(ctx, m.ConvID)
		if err != nil && cr.WasE2EE(m.ConvID) {
			on, err = true, nil // known encrypted: seal, which retries the directory below
		}
		if err != nil {
			cancel()
			e.out.Printf("· can't reach the key directory (%v); conv %d was never encrypted, sending normally", err, m.ConvID)
			return true
		}
		if !on {
			cancel()
			return true
		}
		sealed, err := cr.Seal(ctx, m.ConvID, pt)
		cancel()
		if err == nil {
			m.Body, m.Sealed = "", sealed
			return true
		}
		if time.Since(start)+wait > sealRetryMax {
			e.out.Printf("! NOT sent (conv %d is encrypted and couldn't be sealed: %v): %s", m.ConvID, err, content.Text)
			return false
		}
		e.out.Printf("· conv %d is encrypted but sealing failed (%v); retrying in %s", m.ConvID, err, wait)
		time.Sleep(wait)
	}
}

// SendText sends text to conv, sealed if the conversation is E2EE.
func (e *Engine) SendText(conv int64, text string) {
	m := newPending(conv)
	m.Body = text
	if !e.sealIfE2EE(&m, SealedContent{Text: text}) {
		return
	}
	e.send(m)
}

// SendSealedFile queues the message for an encrypted upload (ZL-M7 E5): the attachment is the
// ciphertext blob (its media id stays visible, the server still authorizes downloads by it) and the
// real name, type and key travel inside the sealed message.
func (e *Engine) SendSealedFile(conv int64, att chat.Attachment, file SealedFile, caption string) {
	m := newPending(conv)
	m.Attachment = &att
	if !e.sealIfE2EE(&m, SealedContent{Text: caption, File: &file}) {
		return
	}
	e.send(m)
}

// flagPlaintext marks a plain message that arrived in an E2EE conversation after it was switched
// on: a server (or a client with a 2s-stale mode cache) can still put one there, and the user
// must not mistake it for a private message (review #8).
func (e *Engine) flagPlaintext(m chat.Message) string {
	cr := e.Crypto()
	if cr == nil || m.Kind != "" || m.Recalled {
		return m.Body
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if since, on, err := cr.Mode(ctx, m.ConvID); err == nil && on && m.ServerID > since {
		return "⚠ NOT ENCRYPTED: " + m.Body
	}
	return m.Body
}

// openSealed turns a sealed message into the text zcli prints, prefixed with 🔒.
func (e *Engine) openSealed(m chat.Message) string {
	cr := e.Crypto()
	if cr == nil {
		return "🔒 (encrypted; this device has no keys yet)"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	pt, err := cr.Open(ctx, m)
	if err != nil {
		return "🔒 (can't decrypt: " + err.Error() + ")"
	}
	var sc SealedContent
	if json.Unmarshal(pt, &sc) != nil {
		return "🔒 " + string(pt)
	}
	out := "🔒 " + sc.Text
	if sc.File != nil {
		out += fmt.Sprintf(" 📎 %s (%d bytes, %s, encrypted)", sc.File.Name, sc.File.Size, sc.File.Mime)
	}
	return out
}
