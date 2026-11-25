package postgres

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/jackc/pgx/v5/pgconn"
)

// uniq makes a name no earlier run has used. users and devices are NOT truncated between tests
// (the seed alice/bob/carol must survive), so a test that counts rows, or that disables or revokes
// someone, uses names of its own: disabling a seed user would break every later test and package,
// and a fixed name would make a rerun against the same database assert on rows it did not create.
func uniq(base string) string {
	return fmt.Sprintf("%s-%d", base, time.Now().UnixNano())
}

// sendAs builds a conv 1 message from an arbitrary sender. The caller picks its server_id, so the
// caller keeps it unique within the test (messages is truncated for each test).
func sendAs(user, device, clientID string) chat.NewMessage {
	m := msg(clientID)
	m.SenderUser, m.SenderDevice = user, device
	return m
}

// count runs a COUNT query on the store's pool.
func count(t *testing.T, st fixture, sql string, args ...any) int {
	t.Helper()
	var n int
	if err := st.pgx.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	return n
}

// TestSaveRegistersSender: until RC-27 makes login the source of users and devices, the first
// SEND from an unknown (user, device) creates both rows, so the identity FKs hold from day one.
func TestSaveRegistersSender(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := uniq("newbie")
	if _, _, err := st.Save(ctx, sendAs(user, "watch", "c-1"), 1, nil); err != nil {
		t.Fatal(err)
	}
	if n := count(t, st, `SELECT count(*) FROM users WHERE user_id = $1 AND display_name = $1 AND password_hash IS NULL`, user); n != 1 {
		t.Fatalf("users rows for %s = %d, want 1 (display_name = user_id, no login)", user, n)
	}
	if n := count(t, st, `SELECT count(*) FROM devices WHERE user_id = $1 AND device_id = 'watch' AND platform = 'unknown'`, user); n != 1 {
		t.Fatalf("devices rows for %s/watch = %d, want 1", user, n)
	}
	// A second send must not duplicate or fail on the existing rows.
	if _, _, err := st.Save(ctx, sendAs(user, "watch", "c-2"), 2, nil); err != nil {
		t.Fatalf("second send from a registered device: %v", err)
	}
	if n := count(t, st, `SELECT count(*) FROM devices WHERE user_id = $1`, user); n != 1 {
		t.Fatalf("devices rows after two sends = %d, want 1", n)
	}
}

// TestSaveRegistersConcurrently: two cores see the same new user at the same instant, on
// different devices. Both inserts of the users row race; ON CONFLICT DO NOTHING lets the loser wait
// for the winner and carry on, so both sends commit and exactly one users row exists.
func TestSaveRegistersConcurrently(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := uniq("race")
	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i, dev := range []string{"a", "b"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _, errs[i] = st.Save(ctx, sendAs(user, dev, "c-"+dev), int64(i+1), nil)
		}()
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("goroutine %d: %v", i, err)
		}
	}
	if n := count(t, st, `SELECT count(*) FROM users WHERE user_id = $1`, user); n != 1 {
		t.Fatalf("users rows = %d, want 1", n)
	}
	if n := count(t, st, `SELECT count(*) FROM devices WHERE user_id = $1`, user); n != 2 {
		t.Fatalf("devices rows = %d, want 2", n)
	}
	if n := count(t, st, `SELECT count(*) FROM messages WHERE sender_user = $1`, user); n != 2 {
		t.Fatalf("messages = %d, want 2", n)
	}
}

// TestSaveRefusesDisabledUser: a disabled account cannot send, and nothing is written for it.
func TestSaveRefusesDisabledUser(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := uniq("disabled")
	if _, _, err := st.Save(ctx, sendAs(user, "phone", "c-1"), 1, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DisableUser(ctx, user); err != nil {
		t.Fatal(err)
	}
	_, _, err := st.Save(ctx, sendAs(user, "phone", "c-2"), 2, nil)
	if !errors.Is(err, chat.ErrUserDisabled) {
		t.Fatalf("append from a disabled user: err = %v, want chat.ErrUserDisabled", err)
	}
	if n := count(t, st, `SELECT count(*) FROM messages WHERE sender_user = $1 AND client_msg_id = 'c-2'`, user); n != 0 {
		t.Fatalf("a refused send left %d message rows", n)
	}
}

// TestSaveRefusesRevokedDeviceRetry: registration runs BEFORE dedupe. A revoked device that
// retries an already committed message must be refused, not handed the old ACK (dup=true), or a
// revoked device would still be talking to the server.
func TestSaveRefusesRevokedDeviceRetry(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := uniq("revoked")
	m := sendAs(user, "phone", "c-1")
	if _, _, err := st.Save(ctx, m, 1, nil); err != nil {
		t.Fatal(err)
	}
	if err := st.RevokeDevice(ctx, user, "phone"); err != nil {
		t.Fatal(err)
	}
	if _, dup, err := st.Save(ctx, m, 2, nil); !errors.Is(err, chat.ErrDeviceRevoked) || dup {
		t.Fatalf("retry from a revoked device: dup=%v err=%v, want chat.ErrDeviceRevoked", dup, err)
	}
	// Revoking one device leaves the user's others alone, and auto-registration never un-revokes.
	if _, _, err := st.Save(ctx, sendAs(user, "pc", "c-2"), 3, nil); err != nil {
		t.Fatalf("another device of the same user: %v", err)
	}
	if n := count(t, st, `SELECT count(*) FROM devices WHERE user_id = $1 AND device_id = 'phone' AND revoked_at IS NOT NULL`, user); n != 1 {
		t.Fatal("the revoked device was un-revoked")
	}
}

// TestDevicesKeyedPerUser: device names are only unique per user ("phone" is everybody's first
// device), so two users with a "phone" get two rows.
func TestDevicesKeyedPerUser(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	u1, u2 := uniq("keyed-a"), uniq("keyed-b")
	if _, _, err := st.Save(ctx, sendAs(u1, "phone", "c-1"), 1, nil); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.Save(ctx, sendAs(u2, "phone", "c-1"), 2, nil); err != nil {
		t.Fatal(err)
	}
	if n := count(t, st, `SELECT count(*) FROM devices WHERE device_id = 'phone' AND user_id IN ($1, $2)`, u1, u2); n != 2 {
		t.Fatalf("devices named phone for the two users = %d, want 2", n)
	}
}

// TestUsersLoginFieldsTogether: login_name_norm and password_hash are both NULL (auto-registered,
// cannot log in) or both set (signed up). One without the other is a half-account.
func TestUsersLoginFieldsTogether(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := uniq("login")
	if _, _, err := st.Save(ctx, sendAs(user, "phone", "c-1"), 1, nil); err != nil {
		t.Fatal(err)
	}
	_, err := st.pgx.Exec(ctx, `UPDATE users SET password_hash = 'x' WHERE user_id = $1`, user)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "23514" {
		t.Fatalf("password without login name: err = %v, want check_violation", err)
	}
	if _, err := st.pgx.Exec(ctx,
		`UPDATE users SET login_name_norm = $2, password_hash = 'x' WHERE user_id = $1`, user, user); err != nil {
		t.Fatalf("setting both together: %v", err)
	}
}

// TestRegisterDeviceIdempotent (v2): HELLO registers the device and its queue head, so even a
// receive-only device (the CLI, never logged in, never sent) is a fan-out target with a queue.
// A second HELLO changes nothing and reads the head back.
func TestRegisterDeviceIdempotent(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := uniq("hello")
	for range 2 {
		head, err := st.RegisterDevice(ctx, user, "cli")
		if err != nil || head != 0 {
			t.Fatalf("RegisterDevice = %d, %v; want 0, nil", head, err)
		}
	}
	if n := count(t, st, `SELECT count(*) FROM device_queue_head WHERE user_id = $1 AND device_id = 'cli'`, user); n != 1 {
		t.Fatalf("%d queue heads, want 1", n)
	}
	exec(t, `UPDATE device_queue_head SET last_action_id = 7 WHERE user_id = '`+user+`'`)
	if head, err := st.RegisterDevice(ctx, user, "cli"); err != nil || head != 7 {
		t.Fatalf("RegisterDevice after 7 entries = %d, %v; want 7", head, err)
	}
}

// TestEveryNewDeviceHasAQueue: a device row made by any path (here a send, which auto-registers
// the sender) gets its queue head in the same statement, so the fan-out worker never meets a
// target device without one.
func TestEveryNewDeviceHasAQueue(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := uniq("sender")
	if _, _, err := st.Save(ctx, sendAs(user, "watch", "c-1"), 1, nil); err != nil {
		t.Fatal(err)
	}
	if n := count(t, st, `SELECT count(*) FROM device_queue_head WHERE user_id = $1 AND device_id = 'watch'`, user); n != 1 {
		t.Fatalf("%d queue heads for a device made by a send, want 1", n)
	}
}

// TestRegisterRevokedDevice: a revoked device or a disabled user is refused at HELLO.
func TestRegisterRevokedDevice(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := uniq("gone")
	if _, err := st.RegisterDevice(ctx, user, "pc"); err != nil {
		t.Fatal(err)
	}
	must(t, st.RevokeDevice(ctx, user, "pc"))
	if _, err := st.RegisterDevice(ctx, user, "pc"); !errors.Is(err, chat.ErrDeviceRevoked) {
		t.Fatalf("revoked device: err = %v, want ErrDeviceRevoked", err)
	}
}

// TestRegisterDeviceRepairsMissingHead: a device row with no queue head (made before the trigger,
// or its head lost) gets one at HELLO instead of failing the registration.
func TestRegisterDeviceRepairsMissingHead(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := uniq("headless")
	if _, err := st.RegisterDevice(ctx, user, "pc"); err != nil {
		t.Fatal(err)
	}
	exec(t, `DELETE FROM device_queue_head WHERE user_id = '`+user+`'`)
	if head, err := st.RegisterDevice(ctx, user, "pc"); err != nil || head != 0 {
		t.Fatalf("RegisterDevice without a head = %d, %v; want 0, nil", head, err)
	}
	if n := count(t, st, `SELECT count(*) FROM device_queue_head WHERE user_id = $1`, user); n != 1 {
		t.Fatalf("%d heads, want 1", n)
	}
}
