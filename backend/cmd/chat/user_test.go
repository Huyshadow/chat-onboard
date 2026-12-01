package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/authsvc"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/testenv"
)

// userTestStore opens the test database. users are not truncated between tests, so every test
// names its accounts with uniqLogin.
func userTestStore(t *testing.T) *postgres.Pool {
	t.Helper()
	st, err := postgres.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	return st
}

func uniqLogin(base string) string { return fmt.Sprintf("%s-%d", base, time.Now().UnixNano()) }

// TestUserAddReadsStdin: the password comes from stdin, is hashed with Argon2id, and is not
// echoed anywhere; the login is normalized and the display name defaults to it.
func TestUserAddReadsStdin(t *testing.T) {
	ctx := context.Background()
	st := userTestStore(t)
	login := uniqLogin("add")
	const pw = "correct horse battery"
	if err := userAdd(ctx, st, strings.ToUpper(" "+login+" "), "Add User", strings.NewReader(pw+"\n")); err != nil {
		t.Fatal(err)
	}
	u, err := st.UserForLogin(ctx, login)
	if err != nil {
		t.Fatal(err)
	}
	if u.DisplayName != "Add User" || u.Disabled {
		t.Fatalf("user = %+v", u)
	}
	if !auth.VerifyPassword(u.PasswordHash, pw) || auth.VerifyPassword(u.PasswordHash, pw+"x") {
		t.Fatal("stored hash does not verify exactly the stdin password")
	}
	if strings.Contains(u.PasswordHash, pw) {
		t.Fatal("the hash contains the plaintext password")
	}

	// A CRLF line ending (Windows pipe) is not part of the password; no display name defaults it.
	crlf := uniqLogin("crlf")
	if err := userAdd(ctx, st, crlf, "", strings.NewReader("pw-crlf\r\n")); err != nil {
		t.Fatal(err)
	}
	u, _ = st.UserForLogin(ctx, crlf)
	if u.DisplayName != crlf || !auth.VerifyPassword(u.PasswordHash, "pw-crlf") {
		t.Fatalf("crlf user = %+v", u)
	}
	// A last line with no newline at all is accepted.
	bare := uniqLogin("bare")
	if err := userAdd(ctx, st, bare, "", strings.NewReader("no-newline")); err != nil {
		t.Fatal(err)
	}
	if err := userAdd(ctx, st, login, "Again", strings.NewReader(pw+"\n")); !errors.Is(err, postgres.ErrUserExists) {
		t.Fatalf("second add: err = %v, want ErrUserExists", err)
	}
}

// TestUserAddRejectsBadInput: empty or oversized passwords and invalid logins create nothing, and
// the error never quotes the password.
func TestUserAddRejectsBadInput(t *testing.T) {
	ctx := context.Background()
	st := userTestStore(t)
	for _, in := range []string{"", "\n", "\r\n"} {
		login := uniqLogin("empty")
		if err := userAdd(ctx, st, login, "", strings.NewReader(in)); err == nil {
			t.Fatalf("empty password %q accepted", in)
		}
		if _, err := st.UserForLogin(ctx, login); !errors.Is(err, postgres.ErrNoUser) {
			t.Fatalf("a user was created for empty password %q: %v", in, err)
		}
	}
	long := strings.Repeat("p", maxPasswordLine+1)
	if err := userAdd(ctx, st, uniqLogin("long"), "", strings.NewReader(long+"\n")); err == nil || strings.Contains(err.Error(), long) {
		t.Fatalf("oversized password: err = %v", err)
	}
	if err := userAdd(ctx, st, "Bad Login!", "", strings.NewReader("pw\n")); !errors.Is(err, auth.ErrBadLogin) {
		t.Fatalf("invalid login: err = %v, want ErrBadLogin", err)
	}
}

// TestUserAddRejectsEmptyPassword is the brief's name for the empty-password case.
func TestUserAddRejectsEmptyPassword(t *testing.T) {
	st := userTestStore(t)
	if err := userAdd(context.Background(), st, uniqLogin("nopw"), "", strings.NewReader("\n")); err == nil {
		t.Fatal("empty password accepted")
	}
}

// TestUserAddClaimsAutoRegisteredUser: alice and bob in the demo are rows Append created with no
// login; `chat user add alice` must give them one instead of failing on the existing user_id.
func TestUserAddClaimsAutoRegisteredUser(t *testing.T) {
	ctx := context.Background()
	st := userTestStore(t)
	user := uniqLogin("auto")
	m := chat.NewMessage{ConvID: 1, ServerID: 1, Epoch: 1, Partition: 1, SenderUser: user, SenderDevice: "phone", ClientMsgID: "c-1", Body: "hi"}
	if _, _, err := postgres.NewMessages(st).Append(ctx, m); err != nil {
		t.Fatal(err)
	}
	if err := userAdd(ctx, st, user, "Auto", strings.NewReader("pw-auto\n")); err != nil {
		t.Fatalf("userAdd on an auto-registered user: %v", err)
	}
	u, err := st.UserForLogin(ctx, user)
	if err != nil || !auth.VerifyPassword(u.PasswordHash, "pw-auto") {
		t.Fatalf("claimed user = %+v, %v", u, err)
	}
}

// addSessions makes a user with two live sessions on different devices.
func addSessions(t *testing.T, st *postgres.Pool, base string) (login string, ids []string) {
	t.Helper()
	ctx := context.Background()
	login = uniqLogin(base)
	if err := userAdd(ctx, st, login, "", strings.NewReader("pw\n")); err != nil {
		t.Fatal(err)
	}
	for _, dev := range []string{"web-1", "web-2"} {
		s, err := st.CreateSession(ctx, postgres.NewSession{UserID: login, DeviceID: dev, Platform: "web",
			RefreshHash: uniqLogin("h-" + dev), TTL: time.Hour})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, s.ID)
	}
	return login, ids
}

// TestUserDisablePublishesKicks: disabling revokes both sessions, publishes each id on
// auth:revoked and leaves a deny key for each with a TTL no longer than 960 s.
func TestUserDisablePublishesKicks(t *testing.T) {
	ctx := context.Background()
	st := userTestStore(t)
	rdb := testenv.Redis(t)
	login, ids := addSessions(t, st, "kick")
	sub := rdb.Subscribe(ctx, proto.ChannelAuthRevoked)
	defer sub.Close()
	if _, err := sub.Receive(ctx); err != nil {
		t.Fatal(err)
	}
	if err := userDisable(ctx, st, rdb, strings.ToUpper(login)); err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{ids[0]: true, ids[1]: true}
	rctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	for range ids {
		m, err := sub.ReceiveMessage(rctx)
		if err != nil {
			t.Fatalf("receive kick: %v", err)
		}
		if !want[m.Payload] {
			t.Fatalf("unexpected or repeated kick %q", m.Payload)
		}
		delete(want, m.Payload)
	}
	for _, id := range ids {
		ttl, err := rdb.TTL(ctx, authsvc.RevokedKey(id)).Result()
		if err != nil || ttl <= 0 || ttl > 960*time.Second {
			t.Errorf("auth:revoked:%s ttl = %v, %v; want 0 < ttl <= 960s", id, ttl, err)
		}
	}
	if u, _ := st.UserForLogin(ctx, login); !u.Disabled {
		t.Fatal("user is not disabled")
	}
	if err := userDisable(ctx, st, rdb, uniqLogin("ghost")); !errors.Is(err, postgres.ErrNoUser) {
		t.Fatalf("disable unknown user: err = %v, want ErrNoUser", err)
	}
}

// TestUserEnable: enable undoes disable's flag but not its revocations.
func TestUserEnable(t *testing.T) {
	ctx := context.Background()
	st := userTestStore(t)
	rdb := testenv.Redis(t)
	login, ids := addSessions(t, st, "enable")
	if err := userDisable(ctx, st, rdb, login); err != nil {
		t.Fatal(err)
	}
	if err := userEnable(ctx, st, strings.ToUpper(login)); err != nil {
		t.Fatal(err)
	}
	if u, err := st.UserForLogin(ctx, login); err != nil || u.Disabled {
		t.Fatalf("after enable: %+v, %v", u, err)
	}
	// The old sessions stay revoked: a second disable has nothing left to revoke.
	revoked, err := st.DisableUser(ctx, login)
	if err != nil || len(revoked) != 0 {
		t.Fatalf("sessions revoked after enable = %v, %v (ids were %v)", revoked, err, ids)
	}
	if err := userEnable(ctx, st, uniqLogin("ghost")); !errors.Is(err, postgres.ErrNoUser) {
		t.Fatalf("enable unknown user: err = %v, want ErrNoUser", err)
	}
}

// TestRunUser: the operator entry point wires flags, stdin, store and Redis; it prints no
// password and refuses a missing --password-stdin.
func TestRunUser(t *testing.T) {
	ctx := context.Background()
	pg := testenv.PGURL(t)
	rdb := testenv.Redis(t)
	t.Setenv("CHAT_PG", pg)
	t.Setenv("CHAT_REDIS", rdb.Options().Addr)
	t.Setenv("CHAT_REDIS_DB", fmt.Sprint(rdb.Options().DB))
	login := uniqLogin("run")
	const pw = "s3cret-run-pw"

	var out bytes.Buffer
	if err := runUser(ctx, []string{"add", login, "--display", "Run User", "--password-stdin"}, strings.NewReader(pw+"\n"), &out); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out.String(), pw) || !strings.Contains(out.String(), login) {
		t.Fatalf("add output = %q", out.String())
	}
	// Flags may also precede the login.
	other := uniqLogin("run2")
	if err := runUser(ctx, []string{"add", "--password-stdin", other}, strings.NewReader(pw+"\n"), &out); err != nil {
		t.Fatal(err)
	}
	if err := runUser(ctx, []string{"add", uniqLogin("nostdin")}, strings.NewReader(pw+"\n"), &out); err == nil || !strings.Contains(err.Error(), "--password-stdin") {
		t.Fatalf("add without --password-stdin: err = %v", err)
	}
	out.Reset()
	if err := runUser(ctx, []string{"disable", login}, nil, &out); err != nil || !strings.Contains(out.String(), login) {
		t.Fatalf("disable = %q, %v", out.String(), err)
	}
	st := userTestStore(t)
	if u, _ := st.UserForLogin(ctx, login); !u.Disabled {
		t.Fatal("runUser disable did not disable")
	}
	if err := runUser(ctx, []string{"enable", login}, nil, &out); err != nil {
		t.Fatal(err)
	}
	if u, _ := st.UserForLogin(ctx, login); u.Disabled {
		t.Fatal("runUser enable did not enable")
	}
	for _, args := range [][]string{nil, {"bogus"}, {"add"}, {"disable"}, {"enable", "a", "b"}} {
		if err := runUser(ctx, args, nil, &out); err == nil || !strings.Contains(err.Error(), "usage: chat user") {
			t.Errorf("runUser(%v): err = %v, want the usage error", args, err)
		}
	}
}
