package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/huydang/backend/internal/platform/auth"
)

// authSecret is CHAT_AUTH_SECRET as bytes, or nil when unset (ZL-M7 A9). It is read from the
// environment, not a flag: flags show up in `ps` and shell history, an environment variable is
// only visible to the process and root. nil keeps every role in the trusting demo mode.
func authSecret() []byte {
	if s := os.Getenv("CHAT_AUTH_SECRET"); s != "" {
		return []byte(s)
	}
	return nil
}

// runToken is `chat token --user alice --device phone [--ttl 1h]`: it plays the login service
// and prints a device token signed with CHAT_AUTH_SECRET. A real login service would check a
// password or a passkey first (handbook ch16: Argon2id, passkeys/MFA); this one only exists so
// the demo has something to log in with.
func runToken(args []string, out io.Writer) error {
	fs := flag.NewFlagSet("token", flag.ContinueOnError)
	user := fs.String("user", "", "user id")
	device := fs.String("device", "", "device id")
	ttl := fs.Duration("ttl", time.Hour, "how long the token is valid")
	if err := fs.Parse(args); err != nil {
		return err
	}
	secret := authSecret()
	if secret == nil {
		return errors.New("CHAT_AUTH_SECRET is not set: the cluster is in trusting demo mode and needs no token")
	}
	if *user == "" || *device == "" {
		return errors.New("usage: chat token --user <user> --device <device> [--ttl 1h]")
	}
	now := time.Now()
	fmt.Fprintln(out, auth.Mint(secret, auth.Claims{Sub: *user, Dev: *device, Iss: auth.Issuer, Aud: auth.Audience,
		Iat: now.Unix(), Exp: now.Add(*ttl).Unix()}))
	return nil
}
