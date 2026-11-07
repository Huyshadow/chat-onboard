package identity

import "context"

// MailService is the sealed mailbox's policy. The mailbox replaces the KEYMAIL frame E2EE.md
// proposed: a sender posts the distribution messages BEFORE the first message they unlock, so a
// recipient that sees an unknown sender key finds it here.
type MailService struct{ box Mailbox }

// NewMailService builds the service over its port.
func NewMailService(box Mailbox) *MailService { return &MailService{box: box} }

// Outgoing is one item a client wants to post.
type Outgoing struct {
	ToUser, ToDevice string
	Sealed           []byte
}

// Post queues sealed items from the caller. The sender is the caller, whatever the request says,
// so a recipient can trust who a pairwise session belongs to. All or none are stored.
func (s *MailService) Post(ctx context.Context, c Caller, items []Outgoing) error {
	if len(items) == 0 || len(items) > MaxMail {
		return ErrBadRequest
	}
	out := make([]Mail, 0, len(items))
	for _, m := range items {
		if m.ToUser == "" || m.ToDevice == "" || len(m.Sealed) == 0 || len(m.Sealed) > MaxMailItem {
			return ErrBadRequest
		}
		out = append(out, Mail{ToUser: m.ToUser, ToDevice: m.ToDevice, FromUser: c.User, FromDevice: c.Device, Sealed: m.Sealed})
	}
	return s.box.PostMail(ctx, out)
}

// Fetch returns the caller's queued items, oldest first. They stay until Ack.
func (s *MailService) Fetch(ctx context.Context, c Caller) ([]Mail, error) {
	return s.box.FetchMail(ctx, c.User, c.Device)
}

// Ack deletes exactly the caller's listed items.
func (s *MailService) Ack(ctx context.Context, c Caller, ids []int64) error {
	if len(ids) == 0 || len(ids) > MaxMail {
		return ErrBadRequest
	}
	return s.box.AckMail(ctx, c.User, c.Device, ids)
}
