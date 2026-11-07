package terminal

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"mime"
	"os"
	"path/filepath"
	"strings"

	"github.com/huydang/backend/internal/client/adapters/e2ee"
	clienthttp "github.com/huydang/backend/internal/client/adapters/http"
	"github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/domain/chat"
)

// Files runs the `file` command: upload over HTTP first, then queue a normal SEND that only
// REFERENCES the file. The REPL runs it in its own goroutine so typing isn't blocked by a 200 MiB
// upload. If the upload fails, running the same command again resumes it (see clienthttp.Upload).
type Files struct {
	Eng                 *application.Engine
	Out                 application.Output
	Media               func() string // media service base URL from HELLO_OK, "" until connected
	User, Device, Token string
	TempDir             string // where an encrypted copy is written before it is uploaded
}

// Send uploads path to conv's media service and queues the message.
func (f *Files) Send(conv int64, path, caption string) {
	base := f.Media()
	if base == "" {
		f.Out.Printf("! no media service yet (offline, or the CS didn't announce one)")
		return
	}
	if cr := f.Eng.Crypto(); cr != nil {
		if on, err := cr.IsE2EE(context.Background(), conv); err == nil && on {
			f.Out.Printf("· encrypting and uploading %s …", filepath.Base(path))
			f.sendSealed(base, conv, path, caption)
			return
		}
	}
	f.Out.Printf("· uploading %s …", filepath.Base(path))
	att, err := clienthttp.UploadWithToken(context.Background(), base, f.User, f.Device, f.Token, path)
	if err != nil {
		f.Out.Printf("! upload failed (run the same command again to resume): %v", err)
		return
	}
	f.Eng.SendFile(conv, chat.Attachment{MediaID: att.MediaID, Name: att.Name, Size: att.Size, Mime: att.Mime, SHA256: att.SHA256}, caption)
}

// sendSealed is `file` for an E2EE conversation (ZL-M7 E5): encrypt the file with a fresh
// random key, upload only the ciphertext under a meaningless name, and put the key, the real name
// and type inside the sealed message. The server stores noise it can't open, can't type and
// can't deduplicate against anyone else's copy: two users sending the same file make two blobs.
func (f *Files) sendSealed(base string, conv int64, path, caption string) {
	ctx := context.Background()
	key, tmp, sf, err := encryptFile(path, f.TempDir)
	if err != nil {
		f.Out.Printf("! could not encrypt %s: %v", path, err)
		return
	}
	defer os.Remove(tmp)
	att, err := clienthttp.UploadWithToken(ctx, base, f.User, f.Device, f.Token, tmp)
	if err != nil {
		f.Out.Printf("! upload failed: %v (an encrypted upload restarts with a new key when retried)", err)
		return
	}
	sf.Key = key
	// the media id stays visible: the server still authorizes downloads by it
	f.Eng.SendSealedFile(conv, chat.Attachment{MediaID: att.MediaID, Name: att.Name, Size: att.Size, Mime: att.Mime, SHA256: att.SHA256}, sf, caption)
}

// encryptFile writes path's encryption under a new file key to a temp file in dir and returns
// the key, the temp path and the plaintext description.
func encryptFile(path, dir string) (key []byte, tmp string, sf application.SealedFile, err error) {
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
	return key, out.Name(), application.SealedFile{Name: filepath.Base(path), Mime: typ, Size: st.Size(), SHA256: hex.EncodeToString(h.Sum(nil))}, nil
}
