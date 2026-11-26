package chat

import (
	"context"

	"github.com/huydang/backend/internal/domain/identity"
)

// SentIDs reads what a device already got accepted.
type SentIDs interface {
	// LastClientMsgID is the client_msg_id of the device's most recently accepted message, "" if
	// it never sent one.
	LastClientMsgID(ctx context.Context, user, device string) (string, error)
}

// DeviceService answers what HELLO_OK tells a device about itself (v5, spec §10 F3): the last
// client_msg_id the server accepted from it. A client that lost its DB (reinstall, crash before a
// save) mints its next ids after max(its own, this), so it never reuses an id; one it reuses
// anyway in another conversation is refused with id_reused, never ACKed as sent.
type DeviceService struct{ ids SentIDs }

// NewDeviceService builds the use case.
func NewDeviceService(ids SentIDs) *DeviceService { return &DeviceService{ids: ids} }

// LastClientMsgID returns the caller device's last accepted client_msg_id, or "".
func (s *DeviceService) LastClientMsgID(ctx context.Context, caller identity.Caller) (string, error) {
	return s.ids.LastClientMsgID(ctx, caller.User, caller.Device)
}
