package audit

import "context"

// Service is the audit trail as the rest of the core and the operator tools see it.
type Service struct{ store Store }

// NewService builds the service over the chain's storage.
func NewService(s Store) *Service { return &Service{store: s} }

// Record appends e to the chain.
func (s *Service) Record(ctx context.Context, e Event) error { return s.store.Audit(ctx, e) }

// Verify checks the whole chain; Report.BadID is non-zero at the first row that does not verify.
func (s *Service) Verify(ctx context.Context) (Report, error) { return s.store.VerifyAudit(ctx) }

// Tail returns the last n rows, oldest first.
func (s *Service) Tail(ctx context.Context, n int) ([]Row, error) {
	return s.store.AuditTail(ctx, n)
}
