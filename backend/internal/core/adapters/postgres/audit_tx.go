package postgres

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// This file is the in-transaction half of the audit chain: only what a recall needs to write its
// record in its own transaction. The public Audit, VerifyAudit and AuditTail stay in the legacy
// store until R7. The two copies of the hash and the lock key must stay identical; a recall row
// written here is verified by store.VerifyAudit (TestRecallAuditRowVerifiesInChain).

// auditLockKey is the advisory lock that makes audit writers take turns (ZL-M7 A8). Two writers
// reading the same head would both link to it and fork the chain; holding this lock from "read
// the head" to COMMIT makes id order and chain order the same thing.
const auditLockKey = 0x63686174 // "chat"

// auditEvent is one sensitive action: who did what to which object, and whether it was allowed.
// It never carries content (a message body, file bytes), only identifiers.
type auditEvent struct {
	ActorUser, ActorDevice string
	Action                 string // e.g. "message.recall", "media.read"
	Object                 string // e.g. "conv/1/seq/5", "media/<id>"
	Outcome                string // "allow" or "deny"
}

// auditHash is sha256(prev ‖ at ‖ each field length-prefixed). The length prefixes make the
// encoding unambiguous: without them ("ab","c") and ("a","bc") would hash the same.
func auditHash(prev []byte, at time.Time, e auditEvent) []byte {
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
func appendAudit(ctx context.Context, tx pgx.Tx, e auditEvent) error {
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

// recallObject names the message a recall withdraws, as audit rows refer to it.
func recallObject(conv, seq int64) string { return fmt.Sprintf("conv/%d/seq/%d", conv, seq) }
