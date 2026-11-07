package audit

import "context"

// Store is the chain in durable storage.
type Store interface {
	// Audit records e in its own transaction. Callers on a read path (media downloads) fail
	// closed: if the record can't be written, the read is refused, because an access with no
	// record is what an audit trail exists to rule out.
	Audit(ctx context.Context, e Event) error

	// VerifyAudit walks the chain in id order and recomputes every link: each row's prev_hash
	// must equal the previous row's hash, and its hash must match its own content. It stops at
	// the first row that fails, and works on a long log in constant memory.
	VerifyAudit(ctx context.Context) (Report, error)

	// AuditTail returns the last n rows, oldest first.
	AuditTail(ctx context.Context, n int) ([]Row, error)
}
