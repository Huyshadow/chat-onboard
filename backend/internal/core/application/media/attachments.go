package media

import (
	"context"
	"errors"

	"github.com/huydang/backend/internal/domain/chat"
)

// AttachmentService answers the SEND use case's question: may this sender attach this file?
type AttachmentService struct{ repo Repository }

// NewAttachmentService builds the use case over its repository.
func NewAttachmentService(repo Repository) *AttachmentService { return &AttachmentService{repo: repo} }

// AttachmentFor turns a client's attachment claim into the server's own version, or returns
// ErrMediaUnusable. Two rules:
//
//  1. The sender must be able to READ the file. Attaching a file to a message grants every
//     member of that conversation read access, so without this check carol could attach any id
//     she learned and hand alice's private upload to whoever she likes. Forwarding a file someone
//     sent you still works, because you can read it.
//  2. Only media_id and name come from the client. size, mime and sha256 come from our row, so
//     a client can't label an HTML file "image/png" for everyone who receives it.
func (a *AttachmentService) AttachmentFor(ctx context.Context, user string, claim chat.Attachment) (chat.Attachment, error) {
	m, err := a.repo.Media(ctx, claim.MediaID)
	if errors.Is(err, ErrNoMedia) {
		return chat.Attachment{}, ErrMediaUnusable
	}
	if err != nil {
		return chat.Attachment{}, err
	}
	if !m.Complete || m.State == MediaRejected { // a quarantined file can't be shared (ZL-M8)
		return chat.Attachment{}, ErrMediaUnusable
	}
	ok, err := a.repo.CanReadMedia(ctx, m.ID, user)
	if err != nil {
		return chat.Attachment{}, err
	}
	if !ok {
		return chat.Attachment{}, ErrMediaUnusable
	}
	name := claim.Name
	if name == "" {
		name = m.Name
	}
	return chat.Attachment{MediaID: m.ID, Name: name, Size: m.Size, Mime: m.Mime, SHA256: m.SHA256}, nil
}
