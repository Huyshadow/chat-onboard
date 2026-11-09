package postgres

import (
	"context"
	"fmt"
	"sync"
	"testing"

	appaudit "github.com/huydang/backend/internal/core/application/audit"
)

// ev builds an audit event for tests.
func ev(action, object string) appaudit.Event {
	return appaudit.Event{ActorUser: "alice", ActorDevice: "phone", Action: action, Object: object, Outcome: "allow"}
}

// TestAuditChainVerifies (ZL-M7 A8, handbook ch16.3 / drill 4): every row's hash covers the
// previous row's hash, so the whole history verifies from the first row to the head.
func TestAuditChainVerifies(t *testing.T) {
	st := open(t)
	ctx := context.Background()
	for i := range 5 {
		if err := st.Audit(ctx, ev("media.read", fmt.Sprintf("media/%d", i))); err != nil {
			t.Fatal(err)
		}
	}
	rep, err := st.VerifyAudit(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if rep.Rows != 5 || rep.BadID != 0 || len(rep.Head) != 32 {
		t.Fatalf("report = %+v, want 5 rows, no bad row, a 32-byte head", rep)
	}
}

// TestAuditRowsAreAppendOnly: the trigger refuses UPDATE and DELETE, so the app's own database
// user can't rewrite history by accident or by SQL injection.
func TestAuditRowsAreAppendOnly(t *testing.T) {
	st := open(t)
	ctx := context.Background()
	st.Audit(ctx, ev("media.read", "media/1"))
	if _, err := st.pgx.Exec(ctx, `UPDATE audit_log SET outcome = 'deny'`); err == nil {
		t.Fatal("UPDATE on audit_log succeeded")
	}
	if _, err := st.pgx.Exec(ctx, `DELETE FROM audit_log`); err == nil {
		t.Fatal("DELETE on audit_log succeeded")
	}
	if _, err := st.pgx.Exec(ctx, `TRUNCATE audit_log`); err == nil {
		t.Fatal("TRUNCATE on audit_log succeeded")
	}
}

// tamper runs sql with the append-only trigger disabled, the way a database superuser could.
func tamper(t *testing.T, st fixture, sql string) {
	t.Helper()
	ctx := context.Background()
	tx, err := st.pgx.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	for _, q := range []string{`ALTER TABLE audit_log DISABLE TRIGGER audit_log_append_only`, sql,
		`ALTER TABLE audit_log ENABLE TRIGGER audit_log_append_only`} {
		if _, err := tx.Exec(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
}

// TestTamperedRowIsDetected (drill 4 probe "someone modifies an audit row in the database"):
// database permissions are not enough, because whoever administers the database can switch the
// trigger off. The chain still catches the edit: the row's stored hash no longer matches its
// content, and verify names that row.
func TestTamperedRowIsDetected(t *testing.T) {
	st := open(t)
	ctx := context.Background()
	for i := range 4 {
		st.Audit(ctx, ev("media.read", fmt.Sprintf("media/%d", i)))
	}
	var victim int64
	st.pgx.QueryRow(ctx, `SELECT id FROM audit_log ORDER BY id OFFSET 2 LIMIT 1`).Scan(&victim)
	tamper(t, st, fmt.Sprintf(`UPDATE audit_log SET actor_user = 'mallory' WHERE id = %d`, victim))
	rep, err := st.VerifyAudit(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if rep.BadID != victim {
		t.Fatalf("verify blamed row %d (%s), want %d", rep.BadID, rep.Reason, victim)
	}
}

// TestDeletedRowIsDetected: deleting a row to hide an access breaks the link of the row after
// it, whose prev_hash points at the hash that is now gone. Recomputing the deleted row's
// successor to cover it would need every later hash recomputed too, and the head would no longer
// match the copy anchored outside the database (`chat audit verify` prints it).
func TestDeletedRowIsDetected(t *testing.T) {
	st := open(t)
	ctx := context.Background()
	for i := range 4 {
		st.Audit(ctx, ev("media.read", fmt.Sprintf("media/%d", i)))
	}
	var ids []int64
	rows, _ := st.pgx.Query(ctx, `SELECT id FROM audit_log ORDER BY id`)
	for rows.Next() {
		var id int64
		rows.Scan(&id)
		ids = append(ids, id)
	}
	tamper(t, st, fmt.Sprintf(`DELETE FROM audit_log WHERE id = %d`, ids[1]))
	rep, err := st.VerifyAudit(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if rep.BadID != ids[2] {
		t.Fatalf("verify blamed row %d (%s), want %d (the row after the deleted one)", rep.BadID, rep.Reason, ids[2])
	}
}

// TestConcurrentAuditKeepsChainLinear: two writers that both read the same head would both link
// to it and fork the chain. The advisory lock makes writers take turns, so 50 concurrent events
// still form one line that verifies.
func TestConcurrentAuditKeepsChainLinear(t *testing.T) {
	st := open(t)
	ctx := context.Background()
	var wg sync.WaitGroup
	for i := range 50 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := st.Audit(ctx, ev("media.read", fmt.Sprintf("media/%d", i))); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	rep, err := st.VerifyAudit(ctx)
	if err != nil || rep.Rows != 50 || rep.BadID != 0 {
		t.Fatalf("report = %+v err %v, want 50 rows that verify", rep, err)
	}
}
