package cli

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/huydang/backend/internal/client/adapters/cryptosession"
	"github.com/huydang/backend/internal/client/adapters/e2ee"
	appclient "github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/contract/proto"
)

// sealedContent is the plaintext inside a sealed message: the text and, for a file, everything
// the server used to see in the attachment (name, type, size, hash) plus the key that opens it.
type sealedContent struct {
	Text string      `json:"t"`
	File *sealedFile `json:"f,omitempty"`
}

// sealedFile describes an encrypted upload. The server's own record of it says only
// "application/octet-stream" under a random name.
type sealedFile struct {
	Key    []byte `json:"key"`
	Name   string `json:"name"`
	Mime   string `json:"mime"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"` // of the plaintext, so the receiver can check what it decrypted
}

// startCrypto loads or creates this device's keys once the media/keys base URL is known
// (HELLO_OK). It runs in the background: E2EE is unavailable until it finishes, plain
// conversations work regardless.
func (c *Client) startCrypto(base string) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cr, err := cryptosession.NewCrypto(ctx, base, c.opt.User, c.opt.Device, c.opt.Token, c.opt.StatePath)
	if err != nil {
		c.printf("· E2EE unavailable: %v", err)
		return
	}
	c.mu.Lock()
	c.crypto = cr
	c.mu.Unlock()
}

// cryptoOrNil returns the device's Crypto once it is ready.
func (c *Client) cryptoOrNil() appclient.Crypto {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.crypto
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
func (c *Client) sealIfE2EE(m *proto.SendMsg, content sealedContent) bool {
	cr := c.cryptoOrNil()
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
			c.printf("· can't reach the key directory (%v); conv %d was never encrypted, sending normally", err, m.ConvID)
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
			c.printf("! NOT sent (conv %d is encrypted and couldn't be sealed: %v): %s", m.ConvID, err, content.Text)
			return false
		}
		c.printf("· conv %d is encrypted but sealing failed (%v); retrying in %s", m.ConvID, err, wait)
		time.Sleep(wait)
	}
}

// sendText sends text to conv, sealed if the conversation is E2EE.
func (c *Client) sendText(conv int64, text string) {
	m := newSend(conv)
	m.Body = text
	if !c.sealIfE2EE(&m, sealedContent{Text: text}) {
		return
	}
	c.send(m)
}

// flagPlaintext marks a plain message that arrived in an E2EE conversation after it was switched
// on: a server (or a client with a 2s-stale mode cache) can still put one there, and the user
// must not mistake it for a private message (review #8).
func (c *Client) flagPlaintext(m proto.Message) string {
	cr := c.cryptoOrNil()
	if cr == nil || m.Kind != "" || m.Recalled {
		return m.Body
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if since, on, err := cr.Mode(ctx, m.ConvID); err == nil && on && m.Seq > since {
		return "⚠ NOT ENCRYPTED: " + m.Body
	}
	return m.Body
}

// openSealed turns a sealed message into the text zcli prints, prefixed with 🔒.
func (c *Client) openSealed(m proto.Message) string {
	cr := c.cryptoOrNil()
	if cr == nil {
		return "🔒 (encrypted; this device has no keys yet)"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	pt, err := cr.Open(ctx, chatMessage(m))
	if err != nil {
		return "🔒 (can't decrypt: " + err.Error() + ")"
	}
	var sc sealedContent
	if json.Unmarshal(pt, &sc) != nil {
		return "🔒 " + string(pt)
	}
	out := "🔒 " + sc.Text
	if sc.File != nil {
		out += fmt.Sprintf(" 📎 %s (%d bytes, %s, encrypted)", sc.File.Name, sc.File.Size, sc.File.Mime)
	}
	return out
}

// sendSealedFile is `file` for an E2EE conversation (ZL-M7 E5): encrypt the file with a fresh
// random key, upload only the ciphertext under a meaningless name, and put the key, the real name
// and type inside the sealed message. The server stores noise it can't open, can't type and
// can't deduplicate against anyone else's copy: two users sending the same file make two blobs.
func (c *Client) sendSealedFile(cr appclient.Crypto, base string, conv int64, path, caption string) {
	ctx := context.Background()
	key, tmp, sf, err := encryptFile(path, filepath.Dir(c.opt.StatePath))
	if err != nil {
		c.printf("! could not encrypt %s: %v", path, err)
		return
	}
	defer os.Remove(tmp)
	att, err := UploadWithToken(ctx, base, c.opt.User, c.opt.Device, c.opt.Token, tmp)
	if err != nil {
		c.printf("! upload failed: %v (an encrypted upload restarts with a new key when retried)", err)
		return
	}
	sf.Key = key
	m := newSend(conv)
	m.Attachment = &att // the media id stays visible: the server still authorizes downloads by it
	if !c.sealIfE2EE(&m, sealedContent{Text: caption, File: &sf}) {
		return
	}
	c.send(m)
}

// encryptFile writes path's encryption under a new file key to a temp file in dir and returns
// the key, the temp path and the plaintext description.
func encryptFile(path, dir string) (key []byte, tmp string, sf sealedFile, err error) {
	src, err := os.Open(path)
	if err != nil {
		return nil, "", sf, err
	}
	defer src.Close()
	key, err = e2ee.NewFileKey()
	if err != nil {
		return nil, "", sf, err
	}
	out, err := os.CreateTemp(dir, "sealed-*.bin")
	if err != nil {
		return nil, "", sf, err
	}
	defer out.Close()
	h := sha256.New()
	if err := e2ee.EncryptStream(out, io.TeeReader(src, h), key); err != nil {
		os.Remove(out.Name())
		return nil, "", sf, err
	}
	st, _ := src.Stat()
	typ := mime.TypeByExtension(strings.ToLower(filepath.Ext(path)))
	if typ == "" {
		typ = "application/octet-stream"
	}
	return key, out.Name(), sealedFile{Name: filepath.Base(path), Mime: typ, Size: st.Size(), SHA256: hex.EncodeToString(h.Sum(nil))}, nil
}

// e2eeCommand runs `e2ee <conv>` and `verify <user> [ok]`.
func (c *Client) e2eeCommand(f []string) {
	cr := c.cryptoOrNil()
	if cr == nil {
		c.printf("! E2EE not ready (not connected yet, or no media/keys service)")
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	switch {
	case f[0] == "e2ee" && len(f) == 2:
		var conv int64
		if _, err := fmt.Sscan(f[1], &conv); err != nil || conv <= 0 {
			c.printf("usage: e2ee <conv>")
			return
		}
		since, err := cr.Enable(ctx, conv)
		if err != nil {
			c.printf("! could not enable E2EE: %v", err)
			return
		}
		c.printf("🔒 conv %d is end-to-end encrypted from #%d on; the server can't read new messages", conv, since+1)
	case f[0] == "verify" && len(f) >= 2:
		num, changed, err := cr.SafetyNumber(ctx, f[1])
		if err != nil {
			c.printf("! %v", err)
			return
		}
		if len(f) == 3 && f[2] == "ok" {
			if err := cr.Pin(ctx, f[1]); err != nil {
				c.printf("! %v", err)
				return
			}
			c.printf("✓ %s's devices pinned; a new or changed device is refused until you verify again", f[1])
			return
		}
		c.printf("safety number with %s: %s", f[1], num)
		if changed {
			c.printf("⚠ it CHANGED since you verified it: %s added, removed or reinstalled a device (or someone added one for them)", f[1])
		}
		c.printf("  compare it with %s in person or on a call; then: verify %s ok", f[1], f[1])
	default:
		c.printf("usage: e2ee <conv> | verify <user> [ok]")
	}
}
