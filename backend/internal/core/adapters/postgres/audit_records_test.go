package postgres

import (
	"context"
	"reflect"
	"testing"

	appaudit "github.com/huydang/backend/internal/core/application/audit"
)

// TestRecordsPreserveAuditVerificationData: the records the application sees must retain what the
// hash chain is computed over, through the adapter: the timestamp at microsecond precision, the
// hashes as raw bytes (including 0x00 and 0xFF), and Report.Rows as a count. It was a domain test
// in R0 (against stand-in types); here it runs against the real records and the Postgres adapter.
func TestRecordsPreserveAuditVerificationData(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	e := appaudit.Event{ActorUser: "alice", ActorDevice: "phone", Action: "message.recall", Object: "conv/1/seq/5", Outcome: "allow"}
	for range 3 {
		if err := st.Audit(ctx, e); err != nil {
			t.Fatal(err)
		}
	}
	rows, err := st.AuditTail(ctx, 3)
	if err != nil || len(rows) != 3 {
		t.Fatalf("tail = %+v (%v), want 3 rows", rows, err)
	}
	prev := genesis
	for i, r := range rows {
		if r.Event != e {
			t.Fatalf("row %d event = %+v, want %+v", i, r.Event, e)
		}
		if r.At.IsZero() || r.At.Nanosecond()%1000 != 0 {
			t.Fatalf("row %d: At %v is not a microsecond instant", i, r.At)
		}
		if len(r.Hash) != 32 || len(r.PrevHash) != 32 {
			t.Fatalf("row %d: hashes are %d and %d bytes, want raw 32-byte values", i, len(r.PrevHash), len(r.Hash))
		}
		if i > 0 && !reflect.DeepEqual(r.PrevHash, prev) {
			t.Fatalf("row %d: prev_hash %x does not link to the previous hash %x", i, r.PrevHash, prev)
		}
		// The verifier's own recomputation, from the returned fields only, must reproduce the hash.
		if got := auditHash(r.PrevHash, r.At, r.Event); !reflect.DeepEqual(got, r.Hash) {
			t.Fatalf("row %d: hash %x, recomputed %x: the record lost verification data", i, r.Hash, got)
		}
		prev = r.Hash
	}
	rep, err := st.VerifyAudit(ctx)
	if err != nil || rep.Rows != 3 || rep.BadID != 0 || !reflect.DeepEqual(rep.Head, prev) {
		t.Fatalf("report = %+v (%v), want 3 rows, head %x", rep, err, prev)
	}
}
