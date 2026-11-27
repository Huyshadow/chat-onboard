package postgres

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/jackc/pgx/v5"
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
				`UPDATE conv_members SET delivered_id = $3, read_id = $4, read_at = NULL WHERE conv_id = $1 AND user_id = $2`,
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
		`SELECT delivered_id, read_id FROM conv_members WHERE conv_id = $1 AND user_id = $2`,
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
	if err := st.SaveCursors(ctx, []chat.ReceiptState{{ConvID: 1, User: "bob", DeliveredID: 5, ReadID: 3}}); err != nil {
		t.Fatal(err)
	}
	if err := st.SaveCursors(ctx, []chat.ReceiptState{{ConvID: 1, User: "bob", DeliveredID: 4, ReadID: 2}}); err != nil {
		t.Fatal(err)
	}
	if d, r := cursorOf(t, st, 1, "bob"); d != 5 || r != 3 {
		t.Fatalf("bob cursors = delivered %d read %d, want 5 and 3", d, r)
	}
}

// TestSaveCursorsReadRaisesDelivered: a READ flushed before its DELIVERED (or alone) would break
// read_id <= delivered_id; reading implies having it, so delivered is raised to match.
func TestSaveCursorsReadRaisesDelivered(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	resetCursors(t, st, 1, 2, 0, "bob")
	if err := st.SaveCursors(ctx, []chat.ReceiptState{{ConvID: 1, User: "bob", DeliveredID: 0, ReadID: 7}}); err != nil {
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
	if err := st.SaveCursors(ctx, []chat.ReceiptState{{ConvID: 1, User: "nobody", DeliveredID: 3, ReadID: 1}}); err != nil {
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
	if err := st.SaveCursors(ctx, []chat.ReceiptState{{ConvID: 1, User: "bob", DeliveredID: 5, ReadID: 3}}); err != nil {
		t.Fatal(err)
	}
	got, err := st.Receipts(ctx, 1)
	if err != nil {
		t.Fatal(err)
	}
	want := chat.ReceiptState{ConvID: 1, User: "bob", DeliveredID: 5, ReadID: 3}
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

// readAtOf reads one member's conv_members.read_at in ms (0 for NULL).
func readAtOf(t *testing.T, st fixture, conv int64, user string) int64 {
	t.Helper()
	var ms int64
	if err := st.pgx.QueryRow(context.Background(),
		`SELECT COALESCE((extract(epoch FROM read_at) * 1000)::bigint, 0) FROM conv_members WHERE conv_id = $1 AND user_id = $2`,
		conv, user).Scan(&ms); err != nil {
		t.Fatal(err)
	}
	return ms
}

// readConv makes conv with alice and rd-bob and 3 messages from alice (rd-bob pts 1..3).
func readConv(t *testing.T, st fixture, conv int64) {
	t.Helper()
	resetConvs(t, st, conv)
	addMembers(t, st, conv, "alice", "rd-bob")
	sendN(t, st, conv, 0, 3)
}

// TestReadWritesOneUpdateInMyLogOnly (v1/3, F2a): my READ is one `read` update in MY log, at
// server_id up_to; nobody else's log gets a row, and read_id / read_at move in the same tx.
func TestReadWritesOneUpdateInMyLogOnly(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	readConv(t, st, 7301)
	before := updatesOf(t, st, 7301)
	bobPts, alicePts := ptsOf(t, st, "rd-bob"), ptsOf(t, st, "alice")
	at := time.UnixMilli(time.Now().UnixMilli())

	moved, pts, err := st.AppendRead(ctx, "rd-bob", 7301, 2, at)
	must(t, err)
	if !moved || pts != (chat.UserPts{Pts: bobPts + 1, PtsCount: 1}) {
		t.Fatalf("AppendRead = %v %+v, want moved at pts %d", moved, pts, bobPts+1)
	}
	got := updatesOf(t, st, 7301)
	if len(got) != len(before)+1 {
		t.Fatalf("rows %d → %d, want exactly one new row", len(before), len(got))
	}
	want := updateRow{User: "rd-bob", Pts: bobPts + 1, PtsCount: 1, Kind: UpdateRead, ServerID: 2}
	if !slices.Contains(got, want) {
		t.Fatalf("rows = %+v, want %+v", got, want)
	}
	if p := ptsOf(t, st, "alice"); p != alicePts {
		t.Fatalf("alice pts %d → %d: another member's log got my READ", alicePts, p)
	}
	if _, r := cursorOf(t, st, 7301, "rd-bob"); r != 2 {
		t.Fatalf("read_id = %d, want 2", r)
	}
	if ms := readAtOf(t, st, 7301, "rd-bob"); ms != at.UnixMilli() {
		t.Fatalf("read_at = %d, want %d", ms, at.UnixMilli())
	}
}

// TestReadNotMovedNoUpdate: a READ at or below the stored read_id writes nothing and returns no
// pts (Review Focus 5); read_at stays where it was.
func TestReadNotMovedNoUpdate(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	readConv(t, st, 7302)
	first := time.UnixMilli(time.Now().UnixMilli())
	_, _, err := st.AppendRead(ctx, "rd-bob", 7302, 2, first)
	must(t, err)
	before, pts := updatesOf(t, st, 7302), ptsOf(t, st, "rd-bob")
	for _, up := range []int64{2, 1, 0} {
		moved, p, err := st.AppendRead(ctx, "rd-bob", 7302, up, first.Add(time.Minute))
		must(t, err)
		if moved || p != (chat.UserPts{}) {
			t.Fatalf("READ %d = %v %+v, want not moved, no pts", up, moved, p)
		}
	}
	if got := updatesOf(t, st, 7302); !slices.Equal(got, before) || ptsOf(t, st, "rd-bob") != pts {
		t.Fatalf("rows %+v, want %+v unchanged", got, before)
	}
	if ms := readAtOf(t, st, 7302, "rd-bob"); ms != first.UnixMilli() {
		t.Fatalf("read_at = %d, want %d (unchanged)", ms, first.UnixMilli())
	}
}

// TestReadSameTxAsCursor (F2c): read_id and the read update commit together; a failure after
// appendUpdates leaves read_id, user_pts and the log as they were.
func TestReadSameTxAsCursor(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	readConv(t, st, 7303)
	before, pts := updatesOf(t, st, 7303), ptsOf(t, st, "rd-bob")
	boom := errors.New("injected failure after appendUpdates")
	st.Pool.beforeReadCommit = func(context.Context, pgx.Tx) error { return boom }
	_, _, err := st.AppendRead(ctx, "rd-bob", 7303, 3, time.Now())
	st.Pool.beforeReadCommit = nil
	if !errors.Is(err, boom) {
		t.Fatalf("err = %v, want the injected failure", err)
	}
	if d, r := cursorOf(t, st, 7303, "rd-bob"); r != 0 || d != 0 {
		t.Fatalf("cursors = %d/%d after the failed READ, want 0/0", d, r)
	}
	if got := updatesOf(t, st, 7303); !slices.Equal(got, before) || ptsOf(t, st, "rd-bob") != pts {
		t.Fatalf("log changed by a failed READ: %+v", got)
	}
}

// TestReadRaisesDelivered: a read implies delivered, so delivered_id is raised to read_id, and a
// delivered_id already above it stays.
func TestReadRaisesDelivered(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	readConv(t, st, 7304)
	_, _, err := st.AppendRead(ctx, "rd-bob", 7304, 2, time.Now())
	must(t, err)
	if d, r := cursorOf(t, st, 7304, "rd-bob"); d != 2 || r != 2 {
		t.Fatalf("cursors = %d/%d, want delivered raised to 2", d, r)
	}
	must(t, st.SaveCursors(ctx, []chat.ReceiptState{{ConvID: 7304, User: "rd-bob", DeliveredID: 3}}))
	_, _, err = st.AppendRead(ctx, "rd-bob", 7304, 3, time.Now())
	must(t, err)
	if d, r := cursorOf(t, st, 7304, "rd-bob"); d != 3 || r != 3 {
		t.Fatalf("cursors = %d/%d, want 3/3", d, r)
	}
}

// TestDifferenceReadCarriesUpToAndReadAt (F2d): a read update in getDifference carries my current
// read_id (which only goes up) and read_at, joined from conv_members; my other device sets its
// read_id from it.
func TestDifferenceReadCarriesUpToAndReadAt(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	readConv(t, st, 7305)
	pts := ptsOf(t, st, "rd-bob")
	_, _, err := st.AppendRead(ctx, "rd-bob", 7305, 2, time.UnixMilli(1_000))
	must(t, err)
	at := time.UnixMilli(time.Now().UnixMilli())
	_, _, err = st.AppendRead(ctx, "rd-bob", 7305, 3, at)
	must(t, err)

	page, err := st.Difference(ctx, "rd-bob", pts, 10)
	must(t, err)
	if len(page.Updates) != 2 {
		t.Fatalf("updates = %+v, want the 2 read updates", page.Updates)
	}
	for i, u := range page.Updates {
		if u.Kind != UpdateRead || u.ConvID != 7305 || u.Pts != pts+int64(i)+1 || u.Read == nil ||
			*u.Read != (chat.ReadInfo{UpTo: 3, ReadAt: at.UnixMilli()}) || u.Message != nil {
			t.Fatalf("update %d = %+v (read %+v), want read up to 3 at %d", i, u, u.Read, at.UnixMilli())
		}
	}
}
