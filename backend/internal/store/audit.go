package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// auditLockKey is the advisory lock that makes audit writers take turns (ZL-M7 A8). Two writers
// reading the same head would both link to it and fork the chain; holding this lock from "read
// the head" to COMMIT makes id order and chain order the same thing.
const auditLockKey = 0x7a616c6f // "zalo"

// AuditEvent is one sensitive action: who did what to which object, and whether it was allowed.
// It never carries content (a message body, file bytes), only identifiers.
type AuditEvent struct {
	ActorUser, ActorDevice string
	Action                 string // e.g. "message.recall", "media.read"
	Object                 string // e.g. "conv/1/seq/5", "media/<id>"
	Outcome                string // "allow" or "deny"
}

// AuditRow is a stored AuditEvent with its place in the chain.
type AuditRow struct {
	ID int64
	At time.Time
	AuditEvent
	PrevHash, Hash []byte
}

// AuditReport is what VerifyAudit found: how many rows it checked, the head hash (copy it
// somewhere the database admin can't write, and a later verify proves nothing before it was
// rewritten), and the first row that does not verify, if any.
type AuditReport struct {
	Rows   int
	Head   []byte
	BadID  int64
	Reason string
}

// auditHash is sha256(prev ‖ at ‖ each field length-prefixed). The length prefixes make the
// encoding unambiguous: without them ("ab","c") and ("a","bc") would hash the same.
func auditHash(prev []byte, at time.Time, e AuditEvent) []byte {
	h := sha256.New()
	h.Write(prev)
	binary.Write(h, binary.BigEndian, at.UnixMicro())
	for _, f := range []string{e.ActorUser, e.ActorDevice, e.Action, e.Object, e.Outcome} {
		binary.Write(h, binary.BigEndian, uint32(len(f)))
		h.Write([]byte(f))
	}
	return h.Sum(nil)
}

// genesis is the prev_hash of the first row.
var genesis = make([]byte, sha256.Size)

// appendAudit links e to the head of the chain inside tx. The caller's transaction decides
// whether the record exists: Append writes a recall's record in the recall's own transaction, so
// neither can commit without the other.
func appendAudit(ctx context.Context, tx pgx.Tx, e AuditEvent) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, auditLockKey); err != nil {
		return err
	}
	prev := genesis
	err := tx.QueryRow(ctx, `SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1`).Scan(&prev)
	if err != nil && err != pgx.ErrNoRows {
		return err
	}
	at := time.Now().UTC().Truncate(time.Microsecond) // Postgres keeps microseconds; the hash must match what it stores
	_, err = tx.Exec(ctx,
		`INSERT INTO audit_log (at, actor_user, actor_device, action, object, outcome, prev_hash, hash)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
		at, e.ActorUser, e.ActorDevice, e.Action, e.Object, e.Outcome, prev, auditHash(prev, at, e))
	return err
}

// Audit records e in its own transaction. Callers on a read path (media downloads) fail closed:
// if the record can't be written, the read is refused, because an access with no record is what
// an audit trail exists to rule out.
func (s *Store) Audit(ctx context.Context, e AuditEvent) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err := appendAudit(ctx, tx, e); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// VerifyAudit walks the chain in id order and recomputes every link: each row's prev_hash must
// equal the previous row's hash, and its hash must match its own content. It stops at the first
// row that fails. It reads with one streaming query, so it works on a long log in constant memory.
func (s *Store) VerifyAudit(ctx context.Context) (AuditReport, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT id, at, actor_user, actor_device, action, object, outcome, prev_hash, hash
		   FROM audit_log ORDER BY id`)
	if err != nil {
		return AuditReport{}, err
	}
	defer rows.Close()
	rep := AuditReport{Head: genesis}
	for rows.Next() {
		var r AuditRow
		if err := rows.Scan(&r.ID, &r.At, &r.ActorUser, &r.ActorDevice, &r.Action, &r.Object,
			&r.Outcome, &r.PrevHash, &r.Hash); err != nil {
			return rep, err
		}
		switch {
		case !bytes.Equal(r.PrevHash, rep.Head):
			rep.BadID, rep.Reason = r.ID, "prev_hash does not match the previous row: a row before it was deleted or rewritten"
		case !bytes.Equal(r.Hash, auditHash(r.PrevHash, r.At, r.AuditEvent)):
			rep.BadID, rep.Reason = r.ID, "hash does not match the row's content: this row was edited"
		}
		if rep.BadID != 0 {
			return rep, nil
		}
		rep.Rows++
		rep.Head = r.Hash
	}
	return rep, rows.Err()
}

// AuditTail returns the last n rows, oldest first.
func (s *Store) AuditTail(ctx context.Context, n int) ([]AuditRow, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT id, at, actor_user, actor_device, action, object, outcome, prev_hash, hash FROM
		   (SELECT * FROM audit_log ORDER BY id DESC LIMIT $1) t ORDER BY id`, n)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []AuditRow
	for rows.Next() {
		var r AuditRow
		if err := rows.Scan(&r.ID, &r.At, &r.ActorUser, &r.ActorDevice, &r.Action, &r.Object,
			&r.Outcome, &r.PrevHash, &r.Hash); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// recallObject names the message a recall withdraws, as audit rows refer to it.
func recallObject(conv, seq int64) string { return fmt.Sprintf("conv/%d/seq/%d", conv, seq) }
