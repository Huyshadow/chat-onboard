// Package http uploads a file to the media service in resumable chunks; file bytes never ride the
// chat connection.
package http

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// videoTypes covers the extensions Go's built-in table lacks (it falls back to OS files, which
// differ between machines).
var videoTypes = map[string]string{".mp4": "video/mp4", ".webm": "video/webm"}

// uploadHTTP is separate from any socket: file bytes never ride the chat connection (ZL-M3).
var uploadHTTP = &http.Client{Timeout: 30 * time.Second}

// Upload sends the file at path to the media service at base and returns the attachment to put
// in a SEND. It is the same algorithm as DeskFlow's uploader, minus the parallel window:
//
//  1. hash the whole file (streaming, so a 200 MiB file isn't loaded into memory);
//  2. POST /media: the same file always gets the same id (content addressing);
//  3. GET status: which chunks does the server already have?
//  4. PUT only the missing ones, each with its own sha256;
//  5. POST complete.
//
// Because of 2 and 3, calling Upload again after ANY failure resumes instead of starting over.
func Upload(ctx context.Context, base, user, device, path string) (proto.Attachment, error) {
	return UploadWithToken(ctx, base, user, device, "", path)
}

// UploadWithToken is Upload for a media service that requires a device token (ZL-M7 A9): every
// request carries it as "Authorization: Bearer", and the server takes the identity from it.
// Explicit fallback cores must share the media directory and database. Each idempotent request
// tries each configured core at most once on a transient failure; refusals are final (edge ⑮).
func UploadWithToken(ctx context.Context, base, user, device, token, path string, fallbacks ...string) (proto.Attachment, error) {
	f, err := os.Open(path)
	if err != nil {
		return proto.Attachment{}, err
	}
	defer f.Close()
	h := sha256.New()
	size, err := io.Copy(h, f)
	if err != nil {
		return proto.Attachment{}, err
	}
	sum := hex.EncodeToString(h.Sum(nil))
	name := filepath.Base(path)
	typ := videoTypes[strings.ToLower(filepath.Ext(name))]
	if typ == "" {
		typ = mime.TypeByExtension(filepath.Ext(name))
	}
	if t, _, err := mime.ParseMediaType(typ); err == nil {
		typ = t
	} else {
		typ = "application/octet-stream"
	}

	bases := append([]string{base}, fallbacks...)
	preferred := 0
	callOnce := func(base, method, p string, body []byte, hdr map[string]string, out any) error {
		// A refusal can arrive before the transport finishes reading the request body.
		// Each attempt owns its bytes so reading the next file chunk cannot race that writer.
		req, err := http.NewRequestWithContext(ctx, method, base+p, bytes.NewReader(bytes.Clone(body)))
		if err != nil {
			return err
		}
		req.Header.Set(proto.HeaderUser, user)
		req.Header.Set(proto.HeaderDevice, device)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		for k, v := range hdr {
			req.Header.Set(k, v)
		}
		resp, err := uploadHTTP.Do(req)
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		if resp.StatusCode >= 300 {
			return &uploadStatusError{method, p, resp.StatusCode}
		}
		if out != nil {
			return json.NewDecoder(resp.Body).Decode(out)
		}
		return nil
	}

	call := func(method, p string, body []byte, hdr map[string]string, out any) error {
		var last error
		for n := range bases {
			if err := ctx.Err(); err != nil {
				return err
			}
			index := (preferred + n) % len(bases)
			last = callOnce(bases[index], method, p, body, hdr, out)
			if last == nil {
				preferred = index
				return nil
			}
			if !uploadTransient(last) {
				return last
			}
		}
		return last
	}

	meta, _ := json.Marshal(map[string]any{"size": size, "sha256": sum, "mime": typ, "name": name})
	var start struct {
		MediaID   string `json:"media_id"`
		ChunkSize int64  `json:"chunk_size"`
	}
	if err := call(http.MethodPost, "/media", meta, nil, &start); err != nil {
		return proto.Attachment{}, err
	}
	var status struct {
		Stored   string `json:"stored"`
		Complete bool   `json:"complete"`
	}
	if err := call(http.MethodGet, "/media/"+start.MediaID+"/status", nil, nil, &status); err != nil {
		return proto.Attachment{}, err
	}
	have, _ := base64.StdEncoding.DecodeString(status.Stored)
	if !status.Complete {
		buf := make([]byte, start.ChunkSize)
		for n, off := 0, int64(0); off < size; n, off = n+1, off+start.ChunkSize {
			if n>>3 < len(have) && have[n>>3]&(1<<(n&7)) != 0 {
				continue
			}
			chunk := buf[:min(start.ChunkSize, size-off)]
			if _, err := f.ReadAt(chunk, off); err != nil {
				return proto.Attachment{}, err
			}
			cs := sha256.Sum256(chunk)
			hdr := map[string]string{"X-Chunk-Sha256": hex.EncodeToString(cs[:])}
			if err := call(http.MethodPut, "/media/"+start.MediaID+"/chunks/"+strconv.Itoa(n), chunk, hdr, nil); err != nil {
				return proto.Attachment{}, err
			}
		}
		if err := call(http.MethodPost, "/media/"+start.MediaID+"/complete", nil, nil, nil); err != nil {
			return proto.Attachment{}, err
		}
	}
	return proto.Attachment{MediaID: start.MediaID, Name: name, Size: size, Mime: typ, SHA256: sum}, nil
}

// uploadStatusError retains the HTTP status so a permanent media refusal cannot trigger failover.
type uploadStatusError struct {
	method, path string
	status       int
}

func (e *uploadStatusError) Error() string {
	return fmt.Sprintf("%s %s: HTTP %d", e.method, e.path, e.status)
}

// uploadTransient limits failover to unavailable services and interrupted responses; changing
// cores cannot repair a bad file, a malformed reply or an authorization refusal.
func uploadTransient(err error) bool {
	var status *uploadStatusError
	if errors.As(err, &status) {
		return status.status == 500 || status.status == 502 || status.status == 503 || status.status == 504
	}
	var transport *url.Error
	return errors.As(err, &transport) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)
}
