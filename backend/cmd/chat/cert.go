package main

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/huydang/backend/internal/platform/tlsx"
)

// runCert is `chat cert [--host 127.0.0.1,localhost] [--out .run/tls]` (ZL-M8): it writes a
// self-signed certificate and key for a TLS CS. The certificate is also what clients trust
// (`chat cli --tls-ca .run/tls/cert.pem`): a self-signed certificate is its own CA.
func runCert(args []string) error {
	fs := flag.NewFlagSet("cert", flag.ContinueOnError)
	hosts := fs.String("host", "127.0.0.1,localhost", "comma-separated IPs and DNS names the certificate is valid for")
	out := fs.String("out", ".run/tls", "directory for cert.pem and key.pem")
	if err := fs.Parse(args); err != nil {
		return err
	}
	certPEM, keyPEM, err := tlsx.SelfSigned(strings.Split(*hosts, ",")...)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(*out, 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(*out, "cert.pem"), certPEM, 0o644); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(*out, "key.pem"), keyPEM, 0o600); err != nil {
		return err
	}
	fmt.Printf("wrote %s/cert.pem and %s/key.pem (valid for %s)\n", *out, *out, *hosts)
	return nil
}
