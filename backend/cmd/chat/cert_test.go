package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestRunCert (ZL-M8): `chat cert` writes a certificate valid for exactly the hosts asked for
// and a key only the owner can read, creates the output directory, and prints where they went.
// A world-readable key.pem would let any local user impersonate the CS.
func TestRunCert(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "nested", "tls")
	out := captureStdout(t)
	if err := runCert([]string{"--host", "127.0.0.1,cs.example.test", "--out", dir}); err != nil {
		t.Fatal(err)
	}
	if got := out.String(); !strings.Contains(got, "wrote "+dir+"/cert.pem and "+dir+"/key.pem (valid for 127.0.0.1,cs.example.test)") {
		t.Fatalf("stdout = %q", got)
	}
	info, err := os.Stat(filepath.Join(dir, "key.pem"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("key.pem: %v mode %v, want 0600", err, info)
	}
	pair, err := tls.LoadX509KeyPair(filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem"))
	if err != nil {
		t.Fatalf("cert and key don't pair: %v", err)
	}
	blk, _ := pem.Decode(mustRead(t, filepath.Join(dir, "cert.pem")))
	crt, err := x509.ParseCertificate(blk.Bytes)
	if err != nil || len(pair.Certificate) == 0 {
		t.Fatal(err)
	}
	if err := crt.VerifyHostname("cs.example.test"); err != nil {
		t.Errorf("cert not valid for the DNS name: %v", err)
	}
	if err := crt.VerifyHostname("127.0.0.1"); err != nil {
		t.Errorf("cert not valid for the IP: %v", err)
	}
	if err := crt.VerifyHostname("other.test"); err == nil {
		t.Error("cert is valid for a host nobody asked for")
	}
}

func mustRead(t *testing.T, p string) []byte {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// TestRunCertErrors: an unknown flag is returned as an error (ContinueOnError, so the binary
// prints it and exits 1 rather than a stack), and an --out that is a file, not a directory,
// fails instead of reporting success.
func TestRunCertErrors(t *testing.T) {
	captureStdout(t)
	if err := runCert([]string{"--nope"}); err == nil {
		t.Error("unknown flag accepted")
	}
	file := filepath.Join(t.TempDir(), "afile")
	os.WriteFile(file, nil, 0o600)
	if err := runCert([]string{"--out", file}); err == nil {
		t.Error("--out pointing at a regular file succeeded")
	}
}
