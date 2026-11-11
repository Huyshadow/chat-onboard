package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"

	"github.com/huydang/backend/internal/core/adapters/authsvc"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/redis/go-redis/v9"
)

const userUsage = "usage: chat user add <login> [--display <name>] --password-stdin | disable <login> | enable <login>"

// maxPasswordLine bounds the stdin read in userAdd. auth.HashPassword accepts any length, so
// without a cap a runaway pipe (`yes | chat user add ...`) would be read into memory until it
// ended. 4 KiB is far above any real password or passphrase.
const maxPasswordLine = 4096

// runUser is `chat user add|disable|enable <login>`, the operator's account tools for the login
// service. The password is read from stdin, never from a flag: flags show up in `ps` and shell
// history. Nothing this command prints or returns contains the password.
func runUser(ctx context.Context, args []string, stdin io.Reader, out io.Writer) error {
	if len(args) == 0 {
		return errors.New(userUsage)
	}
	sub, rest := args[0], args[1:]
	fs := flag.NewFlagSet("user "+sub, flag.ContinueOnError)
	var display *string
	var passwordStdin *bool
	switch sub {
	case "add":
		display = fs.String("display", "", "display name (default: the login)")
		passwordStdin = fs.Bool("password-stdin", false, "read the password from the first line of stdin (required)")
	case "disable", "enable":
	default:
		return fmt.Errorf("unknown user command %q\n%s", sub, userUsage)
	}
	login, err := loginArg(fs, rest)
	if err != nil {
		return err
	}
	norm, err := auth.NormalizeLogin(login)
	if err != nil {
		return err
	}
	if passwordStdin != nil && !*passwordStdin {
		return errors.New("chat user add needs --password-stdin: the password is read from stdin, never from a flag\n" + userUsage)
	}

	st, err := postgres.Open(ctx, pgURL())
	if err != nil {
		return err
	}
	defer st.Close()
	switch sub {
	case "add":
		if err := userAdd(ctx, st, login, *display, stdin); err != nil {
			return err
		}
		fmt.Fprintf(out, "user %s added\n", norm)
	case "disable":
		rdb, err := redisClient()
		if err != nil {
			return err
		}
		defer rdb.Close()
		if err := userDisable(ctx, st, rdb, login); err != nil {
			return err
		}
		fmt.Fprintf(out, "user %s disabled; live sessions revoked and kicked\n", norm)
	case "enable":
		if err := userEnable(ctx, st, login); err != nil {
			return err
		}
		fmt.Fprintf(out, "user %s enabled; they must log in again\n", norm)
	}
	return nil
}

// loginArg parses fs's flags and returns the one positional argument, the login. The standard
// flag package stops at the first non-flag, so `add alice --display Alice` would leave the flags
// unparsed; parsing again after taking the login accepts the flags on either side of it.
func loginArg(fs *flag.FlagSet, args []string) (string, error) {
	if err := fs.Parse(args); err != nil {
		return "", err
	}
	if fs.NArg() == 0 {
		return "", errors.New(userUsage)
	}
	login := fs.Arg(0)
	if err := fs.Parse(fs.Args()[1:]); err != nil {
		return "", err
	}
	if fs.NArg() != 0 {
		return "", errors.New(userUsage)
	}
	return login, nil
}

// userAdd gives login a password, creating the account or, for a user the system already knows
// without a login (the seeded alice and bob, anyone Append auto-registered), claiming it. The
// login is normalized here because the store takes it as given; user_id becomes the normalized
// login. display defaults to it.
func userAdd(ctx context.Context, st *postgres.Pool, login, display string, stdin io.Reader) error {
	norm, err := auth.NormalizeLogin(login)
	if err != nil {
		return err
	}
	pw, err := readPasswordLine(stdin)
	if err != nil {
		return err
	}
	hash, err := auth.HashPassword(pw)
	if err != nil {
		return err
	}
	if display == "" {
		display = norm
	}
	return st.CreateUser(ctx, norm, display, hash)
}

// readPasswordLine reads one line, at most maxPasswordLine bytes, and strips the line ending
// (LF or CRLF). The final line needs no newline, so `printf %s "$pw" | chat user add ...` works.
// Spaces are kept: they may be part of a passphrase. An empty password is refused, and no error
// here quotes what was read.
func readPasswordLine(r io.Reader) (string, error) {
	if r == nil {
		return "", errors.New("no password on stdin")
	}
	br := bufio.NewReader(r)
	var line []byte
	for {
		b, err := br.ReadByte()
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", fmt.Errorf("read password: %w", err)
		}
		if b == '\n' {
			break
		}
		if len(line) >= maxPasswordLine {
			return "", fmt.Errorf("password line is longer than %d bytes", maxPasswordLine)
		}
		line = append(line, b)
	}
	if n := len(line); n > 0 && line[n-1] == '\r' {
		line = line[:n-1]
	}
	if len(line) == 0 {
		return "", errors.New("password is empty: pipe it on stdin, one line")
	}
	return string(line), nil
}

// userDisable switches the account off and kicks every session the store revoked. The database
// commit comes first and is what protects the cluster (Append refuses the user, refresh fails);
// the kicks only make the effect immediate. If Redis fails, the remaining sessions are still
// announced and the errors are returned together: the sessions are already revoked, so a rerun
// would find none left to announce, and the CS closes any missed connection when its token
// expires (spec §5).
func userDisable(ctx context.Context, st *postgres.Pool, rdb *redis.Client, login string) error {
	norm, err := auth.NormalizeLogin(login)
	if err != nil {
		return err
	}
	ids, err := st.DisableUser(ctx, norm)
	if err != nil {
		return err
	}
	var errs []error
	for _, id := range ids {
		if err := authsvc.Announce(ctx, rdb, id); err != nil {
			errs = append(errs, err)
		}
	}
	if len(errs) > 0 {
		return fmt.Errorf("user %s is disabled and %d of %d sessions are revoked, but not every kick was sent: %w",
			norm, len(errs), len(ids), errors.Join(errs...))
	}
	return nil
}

// userEnable undoes userDisable's flag. The sessions it revoked stay revoked (see
// store.EnableUser), so the user logs in again.
func userEnable(ctx context.Context, st *postgres.Pool, login string) error {
	norm, err := auth.NormalizeLogin(login)
	if err != nil {
		return err
	}
	return st.EnableUser(ctx, norm)
}
