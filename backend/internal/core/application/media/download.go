package media

import (
	"context"
	"io"
)

// DownloadService serves finished files to the people who may read them.
type DownloadService struct {
	repo  Repository
	blobs Blobs
	audit Auditor
}

// NewDownloadService builds the use case over its ports.
func NewDownloadService(repo Repository, blobs Blobs, audit Auditor) *DownloadService {
	return &DownloadService{repo: repo, blobs: blobs, audit: audit}
}

// Download is an opened file, ready to serve. The caller closes Body.
type Download struct {
	Media
	Body io.ReadSeekCloser
	Size int64
}

// Open opens the finished file. Who may read it: the uploader, or a member of a conversation
// with a message that references it (Repository.CanReadMedia). Anyone else gets ErrNoMedia, the
// same answer as for an id that doesn't exist.
//
// ZL-M7 A8: every attempt is recorded, refusals included, before any byte is served. If the
// record can't be written the read fails closed: an access without its audit row is exactly
// what the trail exists to rule out.
func (d *DownloadService) Open(ctx context.Context, c Caller, id string) (Download, error) {
	m, err := d.repo.Media(ctx, id)
	if err != nil {
		return Download{}, err
	}
	can, err := d.repo.CanReadMedia(ctx, m.ID, c.User)
	if err != nil {
		return Download{}, err
	}
	can = can && m.State != MediaRejected // quarantined by the saga: never served (ZL-M8)
	outcome := "allow"
	if !can {
		outcome = "deny" // the record must say what was actually done, refusals included
	}
	if err := d.audit.Audit(ctx, AuditEvent{ActorUser: c.User, ActorDevice: c.Device,
		Action: "media.read", Object: "media/" + m.ID, Outcome: outcome}); err != nil {
		return Download{}, err
	}
	if !can {
		return Download{}, ErrNoMedia
	}
	if !m.Complete {
		return Download{}, ErrIncomplete
	}
	body, size, err := d.blobs.Open(m.ID)
	if err != nil {
		return Download{}, err
	}
	return Download{Media: m, Body: body, Size: size}, nil
}
