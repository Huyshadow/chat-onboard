// Package media is the media service (ZL-M3, the artifact's node ⑮ "Media"): files and video
// travel over plain HTTP, never over the chat socket. A chat message only carries a reference
// (proto.Attachment); the bytes are uploaded here first and downloaded from here later.
//
// Why not the socket: a frame is at most 1 MiB, a socket's frames are delivered in order (one
// 200 MiB video would hold every chat message behind it: head-of-line blocking), and the CS's
// per-socket outbox holds 256 frames. Big bytes and small messages need different pipes.
//
// The upload is resumable, in four calls:
//
//	POST /media                     {size, sha256, mime, name} → {media_id, chunk_size}
//	PUT  /media/{id}/chunks/{n}     raw bytes + X-Chunk-Sha256           → 204
//	GET  /media/{id}/status         {stored: base64 bitmap, size, complete}
//	POST /media/{id}/complete       whole-file sha256 check               → {media_id}
//	GET  /media/{id}                the file, with Range support (206 / 416)
//
// Layout on disk, under dir:
//
//	<id>/chunks/<n>   one file per received chunk, until complete
//	<id>/data         the finished file, written once and never changed
//
// Metadata (owner, size, which chunks are stored, complete) is in Postgres, so every core can
// serve every request as long as they share dir. Real systems use object storage for the bytes.
package media

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/httpx"
	"github.com/huydang/backend/internal/store"
)

const (
	// ChunkSize is 512 KiB: a failed chunk costs half a megabyte to resend, and per-request
	// overhead is noise next to it. DeskFlow uses the same number.
	ChunkSize = 512 * 1024

	// MaxSize bounds one file. Checked before a single byte is accepted, so a client can't make
	// the server reserve or hash 10 GB.
	MaxSize = 200 << 20

	// HeaderChunkSHA carries each chunk's sha256, so a corrupted chunk is caught (and resent
	// alone) right away instead of failing the whole-file check at the very end.
	HeaderChunkSHA = "X-Chunk-Sha256"

	// maxMeta caps the POST /media JSON body.
	maxMeta = 4096
)

// inline lists the types a client may display in place. Everything else is served as an opaque
// download. It matches DeskFlow's client allowlist. SVG is deliberately absent: it can carry
// script.
var inline = map[string]bool{
	"image/png": true, "image/jpeg": true, "image/webp": true, "image/gif": true,
	"video/mp4": true, "video/webm": true,
}

// Service serves /media/*. It holds no state of its own besides the directory.
type Service struct {
	st     *store.Store
	dir    string
	secret []byte // ZL-M7 A9: when set, identity comes from a Bearer device token only
}

// New builds the service. dir is created on the first upload.
func New(st *store.Store, dir string) *Service {
	return &Service{st: st, dir: dir}
}

// WithAuth makes the service take the caller's identity from a verified device token
// ("Authorization: Bearer <token>", the one the CS checks at HELLO) and ignore X-Chat-User,
// which the client sets itself. Clients call /media directly, not through a CS, so no CS can
// vouch for them: the token is the only proof of who they are.
func (s *Service) WithAuth(secret []byte) *Service {
	s.secret = secret
	return s
}

// Handler routes the five endpoints. GET /media/{id} also answers HEAD (the Go mux does that),
// which a video player uses to learn the size before fetching ranges.
func (s *Service) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /media", s.handleCreate)
	mux.HandleFunc("PUT /media/{id}/chunks/{n}", s.handlePutChunk)
	mux.HandleFunc("GET /media/{id}/status", s.handleStatus)
	mux.HandleFunc("POST /media/{id}/complete", s.handleComplete)
	mux.HandleFunc("GET /media/{id}", s.handleGet)
	return mux
}

// createReq / createResp / statusResp are the JSON shapes of the contract.
type createReq struct {
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
	Mime   string `json:"mime"`
	Name   string `json:"name"`
}

type createResp struct {
	MediaID   string `json:"media_id"`
	ChunkSize int    `json:"chunk_size"`
}

type statusResp struct {
	Stored   string `json:"stored"`
	Size     int64  `json:"size"`
	Complete bool   `json:"complete"`
	State    string `json:"state,omitempty"` // ZL-M8 saga: processing, ready or rejected
}

// handleCreate starts an upload, or returns the existing one for the same file (content
// addressing, see store.CreateMedia). The size limit is enforced here, before any bytes move:
// a bounded request is cheap to refuse and expensive to accept.
func (s *Service) handleCreate(w http.ResponseWriter, r *http.Request) {
	user, _, ok := s.identity(w, r)
	if !ok {
		return
	}
	var in createReq
	if json.NewDecoder(io.LimitReader(r.Body, maxMeta)).Decode(&in) != nil ||
		in.Size <= 0 || !isSHA256(in.SHA256) || !chat.ValidFileName(in.Name) || in.Name == "" || !validMime(in.Mime) {
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
		return
	}
	if in.Size > MaxSize {
		fail(w, http.StatusRequestEntityTooLarge, proto.CodeBadRequest)
		return
	}
	m, err := s.st.CreateMedia(r.Context(), store.Media{
		ID: uuid.NewString(), Owner: user, SHA256: in.SHA256, Size: in.Size,
		Mime: strings.ToLower(in.Mime), Name: in.Name, ChunkSize: ChunkSize,
	})
	if errors.Is(err, store.ErrSizeMismatch) {
		fail(w, http.StatusUnprocessableEntity, proto.CodeBadRequest)
		return
	}
	if err != nil {
		retry(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, createResp{MediaID: m.ID, ChunkSize: m.ChunkSize})
}

// handlePutChunk stores chunk n. The order of steps is the whole design:
//
//  1. stream the body to a temp file while hashing it (never more than one chunk in memory, and
//     not even that: it goes straight to disk);
//  2. refuse it if the length or hash is wrong (422): the client resends just this chunk;
//  3. fsync, then rename over chunks/<n>. Rename is atomic, so a reader sees the old chunk or
//     the new one, never half of each;
//  4. only then record "n is stored" in Postgres.
//
// A crash between 3 and 4 costs one resend; the reverse order could claim a chunk that never
// reached the disk, and the upload would fail its final hash with no way to tell which chunk.
// Sending n twice just repeats the same steps with the same bytes: idempotent.
func (s *Service) handlePutChunk(w http.ResponseWriter, r *http.Request) {
	m, ok := s.owned(w, r)
	if !ok {
		return
	}
	n, err := strconv.Atoi(r.PathValue("n"))
	want := strings.ToLower(r.Header.Get(HeaderChunkSHA))
	if err != nil || n < 0 || n >= chunkCount(m) || !isSHA256(want) {
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
		return
	}
	if m.Complete {
		// The finished file never changes, so there's nothing to write. Saying "stored" is true.
		w.WriteHeader(http.StatusNoContent)
		return
	}
	dir := filepath.Join(s.dir, m.ID, "chunks")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		retry(w, err)
		return
	}
	tmp, err := os.CreateTemp(dir, strconv.Itoa(n)+".*.tmp")
	if err != nil {
		retry(w, err)
		return
	}
	defer os.Remove(tmp.Name()) // no-op after a successful rename
	defer tmp.Close()
	h := sha256.New()
	expect := chunkLen(m, n)
	got, err := io.Copy(io.MultiWriter(tmp, h), io.LimitReader(r.Body, expect+1))
	if err != nil {
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
		return
	}
	if got != expect || hex.EncodeToString(h.Sum(nil)) != want {
		fail(w, http.StatusUnprocessableEntity, proto.CodeBadRequest)
		return
	}
	if err := tmp.Sync(); err != nil {
		retry(w, err)
		return
	}
	if err := tmp.Close(); err != nil {
		retry(w, err)
		return
	}
	if err := os.Rename(tmp.Name(), filepath.Join(dir, strconv.Itoa(n))); err != nil {
		retry(w, err)
		return
	}
	// fsync of the file saves its bytes; fsync of the directory saves the NAME. Without it a
	// power cut can undo the rename after MarkChunk committed (review 3, #3). The parent is
	// synced too because the first chunk just created the chunks directory itself.
	if err := syncDirs(dir, filepath.Dir(dir)); err != nil {
		retry(w, err)
		return
	}
	err = s.st.MarkChunk(r.Context(), m.ID, n)
	if errors.Is(err, store.ErrMediaComplete) {
		// complete won the race: this chunk is no longer needed, and nothing else will delete it.
		os.RemoveAll(dir)
		err = nil
	}
	if err != nil {
		retry(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleStatus answers "what do you already have?": one bit per chunk, bit i of byte i>>3 is
// chunk i, base64-encoded. A 200 MiB file is 400 chunks, so the whole checkpoint is 50 bytes.
// The client sends only the missing chunks: that is the resume.
func (s *Service) handleStatus(w http.ResponseWriter, r *http.Request) {
	m, ok := s.owned(w, r)
	if !ok {
		return
	}
	count := chunkCount(m)
	bits := make([]byte, (count+7)/8)
	if m.Complete {
		for i := range count {
			bits[i>>3] |= 1 << (i & 7)
		}
	} else {
		have, err := s.st.Chunks(r.Context(), m.ID)
		if err != nil {
			retry(w, err)
			return
		}
		for _, i := range have {
			bits[i>>3] |= 1 << (i & 7)
		}
	}
	httpx.WriteJSON(w, http.StatusOK, statusResp{Stored: base64.StdEncoding.EncodeToString(bits), Size: m.Size, Complete: m.Complete, State: m.State})
}

// handleComplete turns the chunks into the final file. Each chunk was already checked on its
// own; the whole-file sha256 catches what per-chunk checks can't (a chunk sent for the wrong
// index, or a client that declared the wrong hash).
//
// It assembles into a NEW temp file and renames it to data, then marks the upload complete.
// Same "persist before you say done" order as a chunk. data is written once: a late chunk PUT
// can't change a file people are already downloading.
//
// Calling it again after success returns the same answer (idempotent). Two calls racing: the
// first to publish data wins and the other's file is thrown away (see assemble); a loser that
// finds the chunks already deleted re-reads the row, sees complete = true and answers 200 too.
//
// Two failures are made recoverable (review 3, #1 and #3), because a client only resends what
// the status bitmap says is missing:
//   - whole-file hash wrong: forget EVERY chunk, so the client sends them all again;
//   - a chunk's file is gone although its row says stored: forget that chunk, answer 409.
//
// Before the fix both answered in a way that left the bitmap full, and the upload was stuck.
func (s *Service) handleComplete(w http.ResponseWriter, r *http.Request) {
	m, ok := s.owned(w, r)
	if !ok {
		return
	}
	if m.Complete {
		doneUpload(w, m)
		return
	}
	have, err := s.st.Chunks(r.Context(), m.ID)
	if err != nil {
		retry(w, err)
		return
	}
	if len(have) != chunkCount(m) {
		fail(w, http.StatusConflict, proto.CodeBadRequest)
		return
	}
	err = s.assemble(m)
	if err != nil {
		if again, aerr := s.st.Media(r.Context(), m.ID); aerr == nil && again.Complete {
			doneUpload(w, m)
			return
		}
	}
	var missing *missingChunkError
	switch {
	case errors.Is(err, errHashMismatch):
		if ferr := s.st.ForgetChunks(r.Context(), m.ID); ferr != nil {
			retry(w, ferr)
			return
		}
		os.RemoveAll(filepath.Join(s.dir, m.ID, "chunks"))
		fail(w, http.StatusUnprocessableEntity, proto.CodeBadRequest)
		return
	case errors.As(err, &missing):
		if ferr := s.st.ForgetChunks(r.Context(), m.ID, missing.n); ferr != nil {
			retry(w, ferr)
			return
		}
		fail(w, http.StatusConflict, proto.CodeBadRequest)
		return
	case err != nil:
		retry(w, err)
		return
	}
	if err := s.st.CompleteMedia(r.Context(), m.ID); err != nil {
		retry(w, err)
		return
	}
	if err := os.RemoveAll(filepath.Join(s.dir, m.ID, "chunks")); err != nil {
		slog.Warn("media: could not delete chunks (harmless, only disk)", "id", m.ID, "err", err)
	}
	doneUpload(w, m)
}

// errHashMismatch: the chunks don't add up to the sha256 the client declared.
var errHashMismatch = errors.New("media: whole-file sha256 mismatch")

// missingChunkError: chunk n has a row but no file (lost rename, or cores not sharing a dir).
type missingChunkError struct{ n int }

// Error makes missingChunkError an error.
func (e *missingChunkError) Error() string {
	return "media: chunk " + strconv.Itoa(e.n) + " file missing"
}

// assemble concatenates chunks 0..n-1 into a temp file, hashing as it writes (one read of 200
// MiB, not two), and publishes it as <id>/data only if the hash matches.
//
// Publishing uses a hard link, not a rename (review 3, #4). Rename silently REPLACES an
// existing data file; Link fails if one exists. So the first good assembly is the file forever,
// and a racing call that built different bytes (the owner re-sent a chunk in between) can
// neither overwrite nor delete a file people may already be downloading. Checking the hash
// before publishing, not after, is the other half of the same rule.
func (s *Service) assemble(m store.Media) error {
	base := filepath.Join(s.dir, m.ID)
	tmp, err := os.CreateTemp(base, "data.*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	h := sha256.New()
	for n := range chunkCount(m) {
		err := appendChunk(io.MultiWriter(tmp, h), filepath.Join(base, "chunks", strconv.Itoa(n)))
		if errors.Is(err, fs.ErrNotExist) {
			return &missingChunkError{n: n}
		}
		if err != nil {
			return err
		}
	}
	if hex.EncodeToString(h.Sum(nil)) != m.SHA256 {
		return errHashMismatch
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := os.Link(tmp.Name(), filepath.Join(base, "data")); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	return syncDirs(base)
}

// syncDirs fsyncs directories, which is what makes a rename or link inside them durable.
func syncDirs(dirs ...string) error {
	for _, dir := range dirs {
		d, err := os.Open(dir)
		if err != nil {
			return err
		}
		err = d.Sync()
		d.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

// appendChunk copies one chunk file into w.
func appendChunk(w io.Writer, path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = io.Copy(w, f)
	return err
}

// handleGet serves the finished file. Who may read it: the uploader, or a member of a
// conversation with a message that references it (store.CanReadMedia). Anyone else gets 404.
//
// http.ServeContent does the Range work: `Range: bytes=a-b` → 206 + Content-Range, a range
// past the end → 416, plus If-Range against our ETag. That's what lets a video player seek a
// 200 MiB file by fetching only the part it needs.
//
// The headers are the security part. The core's origin must never render a user's file as a
// page: an uploaded text/html or SVG would run script there (stored XSS). So only allowlisted
// image/video types keep their type; everything else is application/octet-stream sent as a
// download, nosniff stops the browser from guessing, and CSP sandbox disables script even if
// something is rendered anyway.
func (s *Service) handleGet(w http.ResponseWriter, r *http.Request) {
	user, device, ok := s.identity(w, r)
	if !ok {
		return
	}
	m, err := s.st.Media(r.Context(), r.PathValue("id"))
	if errors.Is(err, store.ErrNoMedia) {
		fail(w, http.StatusNotFound, proto.CodeForbidden)
		return
	}
	if err != nil {
		retry(w, err)
		return
	}
	can, err := s.st.CanReadMedia(r.Context(), m.ID, user)
	if err != nil {
		retry(w, err)
		return
	}
	// ZL-M7 A8: every attempt is recorded, refusals included, before any byte is served. If the
	// record can't be written the read fails closed (503 retry): an access without its audit row
	// is exactly what the trail exists to rule out.
	can = can && m.State != store.MediaRejected // quarantined by the saga: never served (ZL-M8)
	outcome := "allow"
	if !can {
		outcome = "deny" // the record must say what was actually done, refusals included
	}
	if err := s.st.Audit(r.Context(), store.AuditEvent{ActorUser: user, ActorDevice: device,
		Action: "media.read", Object: "media/" + m.ID, Outcome: outcome}); err != nil {
		retry(w, err)
		return
	}
	if !can {
		fail(w, http.StatusNotFound, proto.CodeForbidden)
		return
	}
	if !m.Complete {
		fail(w, http.StatusConflict, proto.CodeBadRequest)
		return
	}
	f, err := os.Open(filepath.Join(s.dir, m.ID, "data"))
	if err != nil {
		retry(w, err)
		return
	}
	defer f.Close()

	h := w.Header()
	h.Set("ETag", `"`+m.SHA256+`"`)
	h.Set("Cache-Control", "private, max-age=31536000, immutable")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "sandbox")
	disposition := "attachment"
	if inline[m.Mime] {
		h.Set("Content-Type", m.Mime)
		disposition = "inline"
	} else {
		h.Set("Content-Type", "application/octet-stream")
	}
	if cd := mime.FormatMediaType(disposition, map[string]string{"filename": m.Name}); cd != "" {
		h.Set("Content-Disposition", cd)
	} else {
		h.Set("Content-Disposition", disposition)
	}
	http.ServeContent(w, r, "", time.Time{}, f)
}

// owned loads the upload named in the path and checks the caller uploaded it. The upload
// endpoints are owner-only. Anyone else, and an unknown id, get the same 404, so the answer
// doesn't confirm that an id exists.
func (s *Service) owned(w http.ResponseWriter, r *http.Request) (store.Media, bool) {
	user, _, ok := s.identity(w, r)
	if !ok {
		return store.Media{}, false
	}
	m, err := s.st.Media(r.Context(), r.PathValue("id"))
	if errors.Is(err, store.ErrNoMedia) || (err == nil && m.Owner != user) {
		fail(w, http.StatusNotFound, proto.CodeForbidden)
		return store.Media{}, false
	}
	if err != nil {
		retry(w, err)
		return store.Media{}, false
	}
	return m, true
}

// chunkCount is how many chunks the file has: ceil(size / chunk_size).
func chunkCount(m store.Media) int {
	return int((m.Size + int64(m.ChunkSize) - 1) / int64(m.ChunkSize))
}

// chunkLen is chunk n's exact length: chunk_size, except the last one, which holds the rest.
func chunkLen(m store.Media, n int) int64 {
	return min(int64(m.ChunkSize), m.Size-int64(n)*int64(m.ChunkSize))
}

// identity reads the caller, or writes the refusal and returns ok=false. Before ZL-M3 only the
// CS called the core, so the identity headers were set by trusted code; since ZL-M3 a client
// sends them itself, which is acceptable only on the trusting loopback demo. With a secret
// (ZL-M7 A9) the identity comes from the verified device token instead, and a missing or bad
// token is 401 with the existing code "forbidden".
func (s *Service) identity(w http.ResponseWriter, r *http.Request) (user, device string, ok bool) {
	user, device, err := auth.Caller(s.secret, r)
	switch {
	case errors.Is(err, auth.ErrNoIdentity):
		fail(w, http.StatusBadRequest, proto.CodeBadRequest)
	case err != nil:
		fail(w, http.StatusUnauthorized, proto.CodeForbidden)
	}
	return user, device, err == nil
}

// isSHA256 accepts exactly 64 lowercase hex digits.
func isSHA256(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil && s == strings.ToLower(s)
}

// validMime accepts a plain "type/subtype" with no parameters.
func validMime(s string) bool {
	t, params, err := mime.ParseMediaType(s)
	return err == nil && len(params) == 0 && len(s) <= 127 && strings.Count(t, "/") == 1
}

// doneUpload answers a finished upload step with the upload's id, the one success body three handlers share.
func doneUpload(w http.ResponseWriter, m store.Media) {
	httpx.WriteJSON(w, http.StatusOK, map[string]string{"media_id": m.ID})
}

// fail sends the same ErrorMsg shape as the chat API.
func fail(w http.ResponseWriter, status int, code string) {
	httpx.WriteJSON(w, status, proto.ErrorMsg{Code: code})
}

// retry logs an unexpected error and answers 503 "retry": the request may simply be resent.
func retry(w http.ResponseWriter, err error) {
	slog.Error("media request failed", "err", err)
	fail(w, http.StatusServiceUnavailable, proto.CodeRetry)
}
