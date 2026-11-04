package e2ee

import (
	"bytes"
	"crypto/rand"
	"errors"
	"testing"
)

// encryptBytes encrypts pt with a fresh file key and returns (key, ciphertext).
func encryptBytes(t *testing.T, pt []byte) ([]byte, []byte) {
	t.Helper()
	key, err := NewFileKey()
	if err != nil {
		t.Fatal(err)
	}
	var ct bytes.Buffer
	if err := EncryptStream(&ct, bytes.NewReader(pt), key); err != nil {
		t.Fatal(err)
	}
	return key, ct.Bytes()
}

// decryptBytes decrypts ct with key.
func decryptBytes(ct, key []byte) ([]byte, error) {
	var pt bytes.Buffer
	err := DecryptStream(&pt, bytes.NewReader(ct), key)
	return pt.Bytes(), err
}

// TestStreamRoundTrip pins the segment boundary cases of the chunked file AEAD — empty, one byte,
// one byte short of / exactly / one byte over a segment, several segments — and that
// EncryptedSize predicts the ciphertext length the media upload will declare.
func TestStreamRoundTrip(t *testing.T) {
	for _, n := range []int{0, 1, SegmentSize - 1, SegmentSize, SegmentSize + 1, 200 << 10} {
		pt := make([]byte, n)
		rand.Read(pt)
		key, ct := encryptBytes(t, pt)
		if int64(len(ct)) != EncryptedSize(int64(n)) {
			t.Errorf("n=%d: ciphertext %d bytes, EncryptedSize says %d", n, len(ct), EncryptedSize(int64(n)))
		}
		got, err := decryptBytes(ct, key)
		if err != nil || !bytes.Equal(got, pt) {
			t.Errorf("n=%d: round trip failed: %v", n, err)
		}
		if n > 0 {
			if _, err := decryptBytes(ct, randKey(t)); !errors.Is(err, ErrStream) {
				t.Errorf("n=%d: wrong key: err = %v", n, err)
			}
		}
	}
}

// TestStreamTruncationRejected pins the last-segment flag: a file cut at a segment boundary
// (whole trailing segments dropped), cut mid-segment, cut to nothing, or with a segment APPENDED
// after the real final one must fail — without the flag, a boundary cut would decrypt cleanly to
// a shorter file.
func TestStreamTruncationRejected(t *testing.T) {
	const seg = SegmentSize + 16
	key, ct := encryptBytes(t, make([]byte, 200<<10)) // 4 segments: 3 full + 1 of 8 KiB
	cases := map[string][]byte{
		"drop last segment":  ct[:3*seg],
		"drop last two":      ct[:2*seg],
		"cut mid segment":    ct[:len(ct)-100],
		"cut to tag only":    ct[:3*seg+10],
		"empty":              nil,
		"appended segment":   append(bytes.Clone(ct), ct[:seg]...),
		"flipped final byte": append(bytes.Clone(ct[:len(ct)-1]), ct[len(ct)-1]^1),
	}
	for name, c := range cases {
		if _, err := decryptBytes(c, key); !errors.Is(err, ErrStream) {
			t.Errorf("%s: err = %v, want ErrStream", name, err)
		}
	}
	// An empty file is one tag-only final segment; removing it is detected too.
	key0, ct0 := encryptBytes(t, nil)
	if _, err := decryptBytes(ct0[:0], key0); !errors.Is(err, ErrStream) {
		t.Errorf("empty file with its final segment removed: err = %v", err)
	}
}

// TestStreamReorderRejected pins the segment counter in the nonce: swapping two full segments of
// a valid file must fail even though each segment is individually authentic.
func TestStreamReorderRejected(t *testing.T) {
	const seg = SegmentSize + 16
	key, ct := encryptBytes(t, make([]byte, 200<<10))
	swapped := bytes.Clone(ct)
	copy(swapped[0:seg], ct[seg:2*seg])
	copy(swapped[seg:2*seg], ct[0:seg])
	if _, err := decryptBytes(swapped, key); !errors.Is(err, ErrStream) {
		t.Fatalf("swapped segments 0 and 1: err = %v, want ErrStream", err)
	}
}
