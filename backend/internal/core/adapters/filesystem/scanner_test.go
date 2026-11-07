package filesystem

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

// TestScannerFindsSignatureAcrossReads pins the overlap in contains: a signature that starts in
// one 64 KiB read and ends in the next must still be found.
func TestScannerFindsSignatureAcrossReads(t *testing.T) {
	sig := []byte("EICAR-STANDARD-ANTIVIRUS-TEST-FILE")
	for _, at := range []int{0, 64<<10 - 5, 64 << 10, 200000} {
		data := append(bytes.Repeat([]byte("."), at), sig...)
		path := filepath.Join(t.TempDir(), "f")
		os.WriteFile(path, data, 0o600)
		if ok, err := contains(path, sig); err != nil || !ok {
			t.Errorf("signature at %d not found (%v)", at, err)
		}
	}
}
