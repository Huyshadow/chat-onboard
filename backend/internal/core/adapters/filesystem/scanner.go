package filesystem

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"

	appmedia "github.com/huydang/backend/internal/core/application/media"
)

// eicar is the industry-standard antivirus test signature: harmless text every scanner flags.
// The scan step looks for it, which makes "a file the saga must reject" easy to produce in a demo:
//
//	printf 'X5O!P%%@AP[4\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*' > eicar.txt
var eicar = []byte("EICAR-STANDARD-ANTIVIRUS-TEST-FILE")

// Scanner implements appmedia.Scanner over the finished files in dir.
type Scanner struct{ dir string }

var _ appmedia.Scanner = (*Scanner)(nil)

// NewScanner builds a scanner over the media directory dir.
func NewScanner(dir string) *Scanner { return &Scanner{dir: dir} }

// Scan reads <id>/data looking for the signature. A file that cannot be read is a transient
// error; a file that matches is appmedia.ErrInfected.
func (s *Scanner) Scan(_ context.Context, mediaID string) error {
	infected, err := contains(filepath.Join(s.dir, mediaID, "data"), eicar)
	if err != nil {
		return err
	}
	if infected {
		return appmedia.ErrInfected
	}
	return nil
}

// contains reports whether the file at path contains sig, reading it in chunks that overlap by
// len(sig)-1 bytes so a signature split across two reads is still found.
func contains(path string, sig []byte) (bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer f.Close()
	buf := make([]byte, 64<<10)
	carry := 0
	for {
		n, err := f.Read(buf[carry:])
		if bytes.Contains(buf[:carry+n], sig) {
			return true, nil
		}
		if err == io.EOF {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		keep := min(len(sig)-1, carry+n)
		copy(buf, buf[carry+n-keep:carry+n])
		carry = keep
	}
}
