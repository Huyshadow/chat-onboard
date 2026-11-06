package tlsx

import (
	"crypto/tls"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// writePair generates a self-signed pair for hosts into a temp dir and returns the file paths.
func writePair(t *testing.T, hosts ...string) (certFile, keyFile string) {
	t.Helper()
	certPEM, keyPEM, err := SelfSigned(hosts...)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	certFile, keyFile = filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	os.WriteFile(certFile, certPEM, 0o644)
	os.WriteFile(keyFile, keyPEM, 0o600)
	return
}

// TestTLSRoundTrip (ZL-M8, handbook ch07 "what TLS gives: encrypted, integrity-protected transport
// plus endpoint authentication"): a client that trusts the CS's certificate completes the
// handshake and gets bytes through; the server never sees a plaintext connection.
func TestTLSRoundTrip(t *testing.T) {
	certFile, keyFile := writePair(t, "127.0.0.1", "localhost")
	srvConf, err := ServerConfig(certFile, keyFile)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", srvConf)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		io.Copy(c, c) // echo
	}()
	cliConf, err := ClientConfig(certFile)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := tls.Dial("tcp", ln.Addr().String(), cliConf)
	if err != nil {
		t.Fatalf("handshake with a trusted certificate: %v", err)
	}
	defer conn.Close()
	conn.Write([]byte("ping"))
	buf := make([]byte, 4)
	if _, err := io.ReadFull(conn, buf); err != nil || string(buf) != "ping" {
		t.Fatalf("echo = %q %v", buf, err)
	}
	if v := conn.ConnectionState().Version; v != tls.VersionTLS13 {
		t.Fatalf("negotiated TLS version %x, want 1.3", v)
	}
}

// TestTLSRefusesAnUntrustedServer: a client configured to trust one certificate refuses a server
// presenting another, which is the "endpoint authentication" half of TLS: without it, encryption
// only protects you from everyone except the man in the middle.
func TestTLSRefusesAnUntrustedServer(t *testing.T) {
	certFile, keyFile := writePair(t, "127.0.0.1")
	otherCert, _ := writePair(t, "127.0.0.1")
	srvConf, _ := ServerConfig(certFile, keyFile)
	ln, err := tls.Listen("tcp", "127.0.0.1:0", srvConf)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			c.(*tls.Conn).Handshake()
			c.Close()
		}
	}()
	cliConf, _ := ClientConfig(otherCert)
	if _, err := tls.Dial("tcp", ln.Addr().String(), cliConf); err == nil || !strings.Contains(err.Error(), "certificate") {
		t.Fatalf("dial trusting another certificate: %v, want a certificate error", err)
	}
	if _, err := net.Dial("tcp", ln.Addr().String()); err != nil {
		t.Fatal(err)
	}
}
