package e2ee

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"io"
)

// SegmentSize is the plaintext size of every STREAM segment but the last (E2EE.md §3 Media).
// Memory per call is two segments, whatever the file size.
const SegmentSize = 64 << 10

// streamTag is the GCM tag appended to every segment.
const streamTag = 16

const streamInfo = "chat-e2ee/stream-1"

// ErrStream is any failure to authenticate an encrypted file: a flipped bit, swapped segments, a
// segment cut short, segments dropped from the end, or extra segments appended. One error for
// all of them on purpose (see ErrDecrypt).
var ErrStream = errors.New("e2ee: encrypted file is corrupt, reordered or truncated")

// NewFileKey returns a random 32-byte file key. Random, NOT derived from the file's hash:
// convergent encryption would bring back cross-user dedupe but let anyone holding a file confirm
// you uploaded it (E2EE.md §3).
func NewFileKey() ([]byte, error) {
	k := make([]byte, KeySize)
	if _, err := rand.Read(k); err != nil {
		return nil, err
	}
	return k, nil
}

// EncryptedSize is the ciphertext length for n plaintext bytes: one 16-byte tag per segment, and
// always at least one segment (an empty file still gets a final, tag-only segment, so "empty"
// and "everything was cut off" are different ciphertexts).
func EncryptedSize(n int64) int64 {
	segs := (n + SegmentSize - 1) / SegmentSize
	if segs == 0 {
		segs = 1
	}
	return n + segs*streamTag
}

// streamAEAD derives the AES-256-GCM key for one file from its file key.
func streamAEAD(fileKey []byte) (cipher.AEAD, error) {
	if len(fileKey) != KeySize {
		return nil, ErrBadKey
	}
	k, err := hkdf.Key(sha256.New, fileKey, nil, streamInfo, 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(k)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// streamNonce is the STREAM construction's nonce (Hoang, Reyhanitabar, Rogaway, Vizár 2015; the
// same layout `age` uses): an 11-byte big-endian segment counter ‖ one byte that is 0x01 for the
// last segment and 0x00 otherwise.
//
//   - the counter makes each segment decrypt only at its own position: reordering fails;
//   - the last flag makes "the stream ended here" authenticated: dropping trailing segments leaves
//     a final segment that was sealed with flag 0, so it fails when opened with flag 1, and
//     appending a segment makes the real final one be opened with flag 0, which fails too.
//
// A fixed counter-based nonce is safe because the file key is random and encrypts ONE file.
func streamNonce(ctr uint64, last bool) []byte {
	n := make([]byte, 12)
	binary.BigEndian.PutUint64(n[3:11], ctr)
	if last {
		n[11] = 1
	}
	return n
}

// fill reads until buf is full or the source ends; end-of-input is not an error here.
func fill(r io.Reader, buf []byte) (int, error) {
	n, err := io.ReadFull(r, buf)
	if err == io.EOF || err == io.ErrUnexpectedEOF {
		return n, nil
	}
	return n, err
}

// EncryptStream reads src to the end and writes its encryption under fileKey to dst. It reads
// one segment ahead so it knows which segment is the last one before sealing it.
func EncryptStream(dst io.Writer, src io.Reader, fileKey []byte) error {
	gcm, err := streamAEAD(fileKey)
	if err != nil {
		return err
	}
	cur, next := make([]byte, SegmentSize), make([]byte, SegmentSize)
	out := make([]byte, 0, SegmentSize+streamTag)
	n, err := fill(src, cur)
	if err != nil {
		return err
	}
	for ctr := uint64(0); ; ctr++ {
		m := 0
		if n == SegmentSize {
			if m, err = fill(src, next); err != nil {
				return err
			}
		}
		last := m == 0
		if _, err := dst.Write(gcm.Seal(out[:0], streamNonce(ctr, last), cur[:n], nil)); err != nil {
			return err
		}
		if last {
			return nil
		}
		cur, next, n = next, cur, m
	}
}

// DecryptStream authenticates and decrypts src into dst, one segment at a time.
//
// Caveat of every streaming AEAD: segments are written to dst as soon as each one verifies, so a
// TRUNCATED file still delivers its intact prefix before the error. Callers must treat dst as
// garbage unless DecryptStream returned nil (write to a temp file, rename on success).
func DecryptStream(dst io.Writer, src io.Reader, fileKey []byte) error {
	gcm, err := streamAEAD(fileKey)
	if err != nil {
		return err
	}
	const full = SegmentSize + streamTag
	cur, next := make([]byte, full), make([]byte, full)
	out := make([]byte, 0, SegmentSize)
	n, err := fill(src, cur)
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrStream // not even a final segment: everything was cut off
	}
	for ctr := uint64(0); ; ctr++ {
		m := 0
		if n == full {
			if m, err = fill(src, next); err != nil {
				return err
			}
		}
		last := m == 0
		if n < streamTag {
			return ErrStream
		}
		pt, err := gcm.Open(out[:0], streamNonce(ctr, last), cur[:n], nil)
		if err != nil {
			return ErrStream
		}
		if _, err := dst.Write(pt); err != nil {
			return err
		}
		if last {
			return nil
		}
		cur, next, n = next, cur, m
	}
}
