package store_test

import (
	"reflect"
	"testing"
	"time"

	"github.com/huydang/backend/internal/store"
)

// Domain records must retain the timestamp precision and raw hash bytes that
// the existing hash-chain verifier consumes, and report Rows remains a count.
func TestRecordsPreserveAuditVerificationData(t *testing.T) {
	at := time.Unix(1762230000, 123456000).UTC()
	event := auditEvent{ActorUser: "alice", ActorDevice: "phone", Action: "message.recall", Object: "conv/1/seq/5", Outcome: "allow"}
	row := auditRow{ID: 7, At: at, auditEvent: event, PrevHash: []byte{0, 255}, Hash: []byte{128, 0}}
	legacy := store.AuditRow{ID: row.ID, At: row.At, AuditEvent: store.AuditEvent(row.auditEvent), PrevHash: row.PrevHash, Hash: row.Hash}
	if !legacy.At.Equal(at) || legacy.At.UnixMicro() != 1762230000123456 || !reflect.DeepEqual(legacy.Hash, []byte{128, 0}) || !reflect.DeepEqual(legacy.PrevHash, []byte{0, 255}) {
		t.Fatalf("verification data changed: %+v", legacy)
	}
	report := auditReport{Rows: 42, Head: legacy.Hash, BadID: 7, Reason: "hash mismatch"}
	got := store.AuditReport{Rows: report.Rows, Head: report.Head, BadID: report.BadID, Reason: report.Reason}
	if got.Rows != 42 || !reflect.DeepEqual(got.Head, []byte{128, 0}) || got.BadID != 7 || got.Reason != "hash mismatch" {
		t.Fatalf("report changed: %+v", got)
	}
}

type auditEvent struct{ ActorUser, ActorDevice, Action, Object, Outcome string }
type auditRow struct {
	ID int64
	At time.Time
	auditEvent
	PrevHash, Hash []byte
}
type auditReport struct {
	Rows   int
	Head   []byte
	BadID  int64
	Reason string
}
