package cli

import (
	"context"

	clienthttp "github.com/huydang/backend/internal/client/adapters/http"
	"github.com/huydang/backend/internal/contract/proto"
)

// Upload and UploadWithToken delegate to client/adapters/http until the load and sim tools move
// to the client packages (R10).

// Upload sends the file at path to the media service at base and returns the attachment.
func Upload(ctx context.Context, base, user, device, path string) (proto.Attachment, error) {
	return clienthttp.Upload(ctx, base, user, device, path)
}

// UploadWithToken is Upload for a media service that requires a device token.
func UploadWithToken(ctx context.Context, base, user, device, token, path string, fallbacks ...string) (proto.Attachment, error) {
	return clienthttp.UploadWithToken(ctx, base, user, device, token, path, fallbacks...)
}
