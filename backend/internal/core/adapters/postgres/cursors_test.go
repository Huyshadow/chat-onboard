package postgres

import (
	"context"
	"testing"

	"github.com/huydang/backend/internal/domain/chat"
)

// resetCursors puts the given members' receipt cursors at d/r now and back to 0 when the test
// ends. conv_members is NOT truncated between tests (the seed alice/bob/carol must survive), so a
// cursor one test saves would otherwise be the next test's (or package's) starting state, and
// -count=2 would see the first run's leftovers.
func resetCursors(t *testing.T, st fixture, conv int64, d, r int64, users ...string) {
	t.Helper()
	set := func(d, r int64) {
		for _, u := range users {
			if _, err := st.pgx.Exec(context.Background(),
				`UPDATE conv_members SET delivered_seq = $3, read_seq = $4 WHERE conv_id = $1 AND user_id = $2`,
				conv, u, d, r); err != nil {
				t.Errorf("reset cursors of %s in conv %d: %v", u, conv, err)
			}
		}
	}
	set(d, r)
	t.Cleanup(func() { set(0, 0) })
}

// cursorOf reads one member's stored cursors straight from the table.
func cursorOf(t *testing.T, st fixture, conv int64, user string) (d, r int64) {
	t.Helper()
	if err := st.pgx.QueryRow(context.Background(),
		`SELECT delivered_seq, read_seq FROM conv_members WHERE conv_id = $1 AND user_id = $2`,
		conv, user).Scan(&d, &r); err != nil {
		t.Fatalf("read cursors of %s in conv %d: %v", user, conv, err)
	}
	return d, r
}

// TestSaveCursorsMaxMerges: cursors only move forward, so a flush that arrives late (or twice)
// with older numbers can never undo a newer one.
func TestSaveCursorsMaxMerges(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetCursors(t, st, 1, 0, 0, "bob")
	if err := st.SaveCursors(ctx, []chat.ReceiptState{{ConvID: 1, User: "bob", DeliveredSeq: 5, ReadSeq: 3}}); err != nil {
		t.Fatal(err)
	}
	if err := st.SaveCursors(ctx, []chat.ReceiptState{{ConvID: 1, User: "bob", DeliveredSeq: 4, ReadSeq: 2}}); err != nil {
		t.Fatal(err)
	}
	if d, r := cursorOf(t, st, 1, "bob"); d != 5 || r != 3 {
		t.Fatalf("bob cursors = delivered %d read %d, want 5 and 3", d, r)
	}
}

// TestSaveCursorsReadRaisesDelivered: a READ flushed before its DELIVERED (or alone) would break
// read_seq <= delivered_seq; reading implies having it, so delivered is raised to match.
func TestSaveCursorsReadRaisesDelivered(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetCursors(t, st, 1, 2, 0, "bob")
	if err := st.SaveCursors(ctx, []chat.ReceiptState{{ConvID: 1, User: "bob", DeliveredSeq: 0, ReadSeq: 7}}); err != nil {
		t.Fatalf("read past delivered: %v (the receipt CHECK must not fire)", err)
	}
	if d, r := cursorOf(t, st, 1, "bob"); d != 7 || r != 7 {
		t.Fatalf("bob cursors = delivered %d read %d, want 7 and 7", d, r)
	}
}

// TestSaveCursorsSkipsUnknownMember: a cursor for someone with no conv_members row is dropped, not
// an error (a flush batch must not fail because one member was removed) and not an insert.
func TestSaveCursorsSkipsUnknownMember(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if err := st.SaveCursors(ctx, []chat.ReceiptState{{ConvID: 1, User: "nobody", DeliveredSeq: 3, ReadSeq: 1}}); err != nil {
		t.Fatal(err)
	}
	if n := count(t, st, `SELECT count(*) FROM conv_members WHERE conv_id = 1 AND user_id = 'nobody'`); n != 0 {
		t.Fatalf("rows for nobody = %d, want 0", n)
	}
}

// TestSaveCursorsEmptyBatch: nothing to save is not an error and not a round trip.
func TestSaveCursorsEmptyBatch(t *testing.T) {
	st := open(t)
	if err := st.SaveCursors(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
}

// TestReceiptsFromPostgres: the SYNC snapshot's fallback lists active members with a cursor, by
// user; members with nothing to show and members who left are not in it.
func TestReceiptsFromPostgres(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetCursors(t, st, 1, 0, 0, "alice", "bob")
	if err := st.SaveCursors(ctx, []chat.ReceiptState{{ConvID: 1, User: "bob", DeliveredSeq: 5, ReadSeq: 3}}); err != nil {
		t.Fatal(err)
	}
	got, err := st.Receipts(ctx, 1)
	if err != nil {
		t.Fatal(err)
	}
	want := chat.ReceiptState{ConvID: 1, User: "bob", DeliveredSeq: 5, ReadSeq: 3}
	if len(got) != 1 || got[0] != want {
		t.Fatalf("Receipts(1) = %+v, want [%+v] (alice has no cursor)", got, want)
	}

	// Someone who left loses access, and with it their place in the snapshot.
	if _, err := st.pgx.Exec(ctx, `UPDATE conv_members SET left_at = now() WHERE conv_id = 1 AND user_id = 'bob'`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		st.pgx.Exec(context.Background(), `UPDATE conv_members SET left_at = NULL WHERE conv_id = 1 AND user_id = 'bob'`)
	})
	if got, err := st.Receipts(ctx, 1); err != nil || len(got) != 0 {
		t.Fatalf("Receipts(1) after bob left = %+v, %v, want none", got, err)
	}
}

// TestActiveIn (Task 3 MINOR M): one read answers which of the asked conversations the user is
// an ACTIVE member of. A conversation the user left (left_at set) is false, as are one they were
// never in and one that does not exist; nothing outside the asked list comes back.
func TestActiveIn(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	const left = 9201 // conv 1 and 2 are the seed's
	exec(t, `INSERT INTO conv_members (conv_id, user_id) VALUES (9201, 'bob'), (9201, 'alice') ON CONFLICT DO NOTHING`)
	exec(t, `UPDATE conv_members SET left_at = now() WHERE conv_id = 9201 AND user_id = 'bob'`)
	t.Cleanup(func() {
		st.pgx.Exec(context.Background(), `DELETE FROM conv_members WHERE conv_id = 9201`)
	})
	got, err := st.ActiveIn(ctx, "bob", []int64{1, left, 9202})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || !got[1] || got[left] || got[9202] {
		t.Fatalf("ActiveIn(bob) = %v, want only conv 1 (left %d, 9202 never)", got, left)
	}
	if got, err := st.ActiveIn(ctx, "carol", []int64{1, 2}); err != nil || len(got) != 1 || !got[2] {
		t.Fatalf("ActiveIn(carol, [1 2]) = %v (%v), want only conv 2", got, err)
	}
	if got, err := st.ActiveIn(ctx, "bob", nil); err != nil || len(got) != 0 {
		t.Fatalf("ActiveIn(bob, none) = %v (%v), want empty", got, err)
	}
}
