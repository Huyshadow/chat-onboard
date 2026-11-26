package postgres

import (
	"context"
	"errors"
	"sync"
	"testing"

	appmedia "github.com/huydang/backend/internal/core/application/media"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/jackc/pgx/v5/pgconn"
)

// resetConvs removes everything a test put in the given conversations, now and again when the test
// ends. conv_members, conversations and users are NOT truncated between tests (the seed
// alice/bob/carol must survive), so a test that inserts members or relies on a conversation row
// being absent starts from a known state and leaves nothing behind: no full (50-member) conversation
// for the next test or package to trip over, and -count=N reruns see the same state.
func resetConvs(t *testing.T, st fixture, convs ...int64) {
	t.Helper()
	wipe := wipeConvs(t, st, convs...)
	wipe()
	t.Cleanup(wipe)
}

// cleanupConvs is resetConvs without the wipe up front, for conversations the test has just
// created (CreateConversation draws the id, so it can't be reset before).
func cleanupConvs(t *testing.T, st fixture, convs ...int64) {
	t.Helper()
	t.Cleanup(wipeConvs(t, st, convs...))
}

// wipeConvs returns the delete that resetConvs and cleanupConvs run.
func wipeConvs(t *testing.T, st fixture, convs ...int64) func() {
	return func() {
		ctx := context.Background()
		for _, c := range convs {
			for _, q := range []string{
				`DELETE FROM outbox WHERE conv_id = $1`,
				`DELETE FROM user_updates WHERE conv_id = $1`,
				`DELETE FROM observation_events WHERE conv_id = $1`, // references messages
				`DELETE FROM message_reactions WHERE conv_id = $1`,  // references messages
				`DELETE FROM messages WHERE conv_id = $1`,
				`DELETE FROM conv_members WHERE conv_id = $1`,
				`DELETE FROM conv_event_counter WHERE conv_id = $1`,
				`DELETE FROM conversations WHERE conv_id = $1`,
			} {
				if _, err := st.pgx.Exec(ctx, q, c); err != nil {
					t.Errorf("reset conv %d: %s: %v", c, q, err)
				}
			}
		}
	}
}

// fillConv adds n active members cap-1..cap-n to conv in one statement. The usernames are fixed
// (users are never deleted, so a rerun just finds them), and the trigger's cap check runs per row,
// so filling to exactly the cap (50) also proves the 50th join is allowed.
func fillConv(t *testing.T, st fixture, conv int64, n int) {
	t.Helper()
	if _, err := st.pgx.Exec(context.Background(),
		`INSERT INTO conv_members (conv_id, user_id) SELECT $1, 'cap-' || g FROM generate_series(1, $2::int) g`,
		conv, n); err != nil {
		t.Fatalf("fill conv %d with %d members: %v", conv, n, err)
	}
}

// wantGroupFull fails unless err is the check_violation the cap raises.
func wantGroupFull(t *testing.T, err error) {
	t.Helper()
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "23514" || pgErr.Message != "group_full" {
		t.Fatalf("err = %v, want check_violation (23514) with message group_full", err)
	}
}

// TestAppendRegistersConversation: the first message of a conversation that nobody registered
// creates its conversations row and its event counter, so the messages foreign key holds.
func TestAppendRegistersConversation(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 4242)
	m := sendAs(uniq("conv"), "phone", "c-1", 1)
	m.ConvID, m.Partition = 4242, int(4242%16)
	if _, _, err := st.Append(ctx, m); err != nil {
		t.Fatal(err)
	}
	if n := count(t, st, `SELECT count(*) FROM conversations WHERE conv_id = 4242 AND kind = 'group'`); n != 1 {
		t.Fatalf("conversations rows for 4242 = %d, want 1", n)
	}
	// The counter row exists (register made it at 1) and the send's message_created event took
	// number 1, so it now reads 2.
	if n := count(t, st, `SELECT count(*) FROM conv_event_counter WHERE conv_id = 4242 AND next_event_seq = 2`); n != 1 {
		t.Fatalf("conv_event_counter rows for 4242 with next_event_seq 2 = %d, want 1", n)
	}
	// A second message must find both rows and not fail on them.
	m2 := sendAs(m.SenderUser, "phone", "c-2", 2)
	m2.ConvID, m2.Partition = 4242, int(4242%16)
	if _, _, err := st.Append(ctx, m2); err != nil {
		t.Fatalf("second message in a registered conversation: %v", err)
	}
	if n := count(t, st, `SELECT count(*) FROM conversations WHERE conv_id = 4242`); n != 1 {
		t.Fatalf("conversations rows after two sends = %d, want 1", n)
	}
}

// TestMemberInsertRegisters: members come from raw SQL (load, sim, tests), so the insert itself
// registers the user and the conversation (with its counter).
func TestMemberInsertRegisters(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 4343)
	user := uniq("newuser")
	if _, err := st.pgx.Exec(ctx, `INSERT INTO conv_members (conv_id, user_id) VALUES (4343, $1)`, user); err != nil {
		t.Fatal(err)
	}
	if n := count(t, st, `SELECT count(*) FROM users WHERE user_id = $1`, user); n != 1 {
		t.Fatalf("users rows for %s = %d, want 1", user, n)
	}
	if n := count(t, st, `SELECT count(*) FROM conversations WHERE conv_id = 4343`); n != 1 {
		t.Fatalf("conversations rows for 4343 = %d, want 1", n)
	}
	if n := count(t, st, `SELECT count(*) FROM conv_event_counter WHERE conv_id = 4343 AND next_event_seq = 1`); n != 1 {
		t.Fatalf("conv_event_counter rows for 4343 = %d, want 1", n)
	}
}

// TestLeftMemberIsNotMember: someone who left keeps their conv_members row (and, later, their
// reactions) but loses access: IsMember, Members and ConvDevices all stop seeing them.
func TestLeftMemberIsNotMember(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	// Known state before AND after: carol is an active member of conv 2, whatever ran earlier.
	restore := func() {
		st.pgx.Exec(context.Background(), `UPDATE conv_members SET left_at = NULL WHERE conv_id = 2 AND user_id = 'carol'`)
		st.pgx.Exec(context.Background(), `DELETE FROM e2e_devices WHERE user_id IN ('bob', 'carol') AND device = 'phone'`)
	}
	restore()
	t.Cleanup(restore)
	for _, u := range []string{"bob", "carol"} {
		if _, err := st.pgx.Exec(ctx,
			`INSERT INTO e2e_devices (user_id, device, ik_sig, ik_dh, spk_id, spk, spk_sig)
			 VALUES ($1, 'phone', '\x01', '\x02', 1, '\x03', '\x04')`, u); err != nil {
			t.Fatal(err)
		}
	}

	if ok, err := st.IsMember(ctx, 2, "carol"); err != nil || !ok {
		t.Fatalf("before leaving: IsMember = %v, %v, want true", ok, err)
	}
	if _, err := st.pgx.Exec(ctx, `UPDATE conv_members SET left_at = now() WHERE conv_id = 2 AND user_id = 'carol'`); err != nil {
		t.Fatal(err)
	}
	if ok, err := st.IsMember(ctx, 2, "carol"); err != nil || ok {
		t.Fatalf("after leaving: IsMember = %v, %v, want false", ok, err)
	}
	members, err := st.Members(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	for _, u := range members {
		if u == "carol" {
			t.Fatalf("Members(2) = %v, still lists carol", members)
		}
	}
	if len(members) != 2 {
		t.Fatalf("Members(2) = %v, want alice and bob", members)
	}
	devs, err := st.ConvDevices(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(devs) != 1 || devs[0].User != "bob" {
		t.Fatalf("ConvDevices(2) = %+v, want only bob's phone (carol left)", devs)
	}
	// The row is still there: leaving is not deleting.
	if n := count(t, st, `SELECT count(*) FROM conv_members WHERE conv_id = 2 AND user_id = 'carol' AND left_at IS NOT NULL`); n != 1 {
		t.Fatalf("carol's row after leaving: %d, want 1", n)
	}
}

// The cap itself (50 allowed, the 51st refused) is TestGroupCap50 in updates_test.go; it replaced
// TestGroupFullAt1000 when v1 lowered the cap (spec §8.13).

// TestGroupFullConcurrentJoins: at 49 members (one short of the cap) two joins race. The FOR UPDATE on the conversation
// row serialises them, so the second one counts the first and is refused: exactly one succeeds.
func TestGroupFullConcurrentJoins(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 4545)
	fillConv(t, st, 4545, chat.MaxGroupMembers-1)
	start := make(chan struct{})
	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i, u := range []string{"cap-joiner-a", "cap-joiner-b"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			_, errs[i] = st.pgx.Exec(ctx, `INSERT INTO conv_members (conv_id, user_id) VALUES (4545, $1)`, u)
		}()
	}
	close(start)
	wg.Wait()
	ok := 0
	for _, err := range errs {
		if err == nil {
			ok++
		} else {
			wantGroupFull(t, err)
		}
	}
	if ok != 1 {
		t.Fatalf("%d of 2 concurrent joins succeeded (errs %v), want exactly 1", ok, errs)
	}
	if n := count(t, st, `SELECT count(*) FROM conv_members WHERE conv_id = 4545`); n != chat.MaxGroupMembers {
		t.Fatalf("members = %d, want %d", n, chat.MaxGroupMembers)
	}
}

// TestGroupFullIgnoresLeavers: only ACTIVE members count. When one of 50 leaves, a newcomer
// fits; the leaver cannot then come back, because that would make 51 active.
func TestGroupFullIgnoresLeavers(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetConvs(t, st, 4646)
	fillConv(t, st, 4646, chat.MaxGroupMembers)
	if _, err := st.pgx.Exec(ctx, `UPDATE conv_members SET left_at = now() WHERE conv_id = 4646 AND user_id = 'cap-1'`); err != nil {
		t.Fatalf("leaving a full group: %v", err)
	}
	if _, err := st.pgx.Exec(ctx, `INSERT INTO conv_members (conv_id, user_id) VALUES (4646, 'cap-extra')`); err != nil {
		t.Fatalf("joining after a leave: %v", err)
	}
	_, err := st.pgx.Exec(ctx, `UPDATE conv_members SET left_at = NULL WHERE conv_id = 4646 AND user_id = 'cap-1'`)
	wantGroupFull(t, err)
}

// TestReceiptCheck: a member cannot have read past what was delivered.
func TestReceiptCheck(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	restore := func() {
		st.pgx.Exec(context.Background(), `UPDATE conv_members SET read_seq = 0, delivered_seq = 0 WHERE conv_id = 1 AND user_id = 'alice'`)
	}
	restore()
	t.Cleanup(restore)
	_, err := st.pgx.Exec(ctx, `UPDATE conv_members SET read_seq = 5, delivered_seq = 3 WHERE conv_id = 1 AND user_id = 'alice'`)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "23514" {
		t.Fatalf("read_seq 5 > delivered_seq 3: err = %v, want check_violation", err)
	}
	if _, err := st.pgx.Exec(ctx, `UPDATE conv_members SET read_seq = 3, delivered_seq = 5 WHERE conv_id = 1 AND user_id = 'alice'`); err != nil {
		t.Fatalf("read_seq 3 <= delivered_seq 5: %v", err)
	}
}

// TestLeaverLosesMediaAccess: media access follows the conversation, so someone who left (left_at
// set, row kept) can no longer download a file shared there, while the others still can.
func TestLeaverLosesMediaAccess(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	restore := func() {
		st.pgx.Exec(context.Background(), `UPDATE conv_members SET left_at = NULL WHERE conv_id = 2 AND user_id = 'carol'`)
		st.pgx.Exec(context.Background(), `DELETE FROM messages WHERE conv_id = 2`)
	}
	restore()
	t.Cleanup(restore)

	m, err := st.CreateMedia(ctx, newMedia("leaver"))
	must(t, err)
	must(t, st.CompleteMedia(ctx, m.ID))
	att, err := appmedia.NewAttachmentService(st.Pool).AttachmentFor(ctx, "alice", chat.Attachment{MediaID: m.ID})
	must(t, err)
	in := msg(1, 1, "leaver-file")
	in.ConvID, in.Partition, in.Attachment = 2, 2, &att
	if _, _, err := st.Append(ctx, in); err != nil {
		t.Fatal(err)
	}

	if ok, err := st.CanReadMedia(ctx, m.ID, "carol"); err != nil || !ok {
		t.Fatalf("active member carol: CanReadMedia = %v, %v, want true", ok, err)
	}
	if _, err := st.pgx.Exec(ctx, `UPDATE conv_members SET left_at = now() WHERE conv_id = 2 AND user_id = 'carol'`); err != nil {
		t.Fatal(err)
	}
	if ok, err := st.CanReadMedia(ctx, m.ID, "carol"); err != nil || ok {
		t.Fatalf("carol after leaving: CanReadMedia = %v, %v, want false", ok, err)
	}
	if ok, err := st.CanReadMedia(ctx, m.ID, "bob"); err != nil || !ok {
		t.Fatalf("bob (still a member): CanReadMedia = %v, %v, want true", ok, err)
	}
}
