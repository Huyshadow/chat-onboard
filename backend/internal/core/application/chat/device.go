package chat

import (
	"context"

	"github.com/huydang/backend/internal/domain/identity"
)

// DeviceStates reads what HELLO_OK needs about a device: its highest accepted client_msg_id ("" if
// it never sent one) and its user's current pts.
type DeviceStates interface {
	DeviceState(ctx context.Context, user, device string) (lastClientMsgID string, pts int64, err error)
}

// DeviceService answers what HELLO_OK tells a device about itself (v5, spec §10 F3): the highest
// client_msg_id the server accepted from it, and its user's current pts (the CS clamps its push
// dedupe to it). A client that lost its DB (reinstall, crash before a
// save) mints its next ids after max(its own, this), so it never reuses an id; one it reuses
// anyway in another conversation is refused with id_reused, never ACKed as sent.
type DeviceService struct{ states DeviceStates }

// NewDeviceService builds the use case.
func NewDeviceService(states DeviceStates) *DeviceService { return &DeviceService{states: states} }

// State returns the caller device's highest accepted client_msg_id (or "") and its user's pts.
func (s *DeviceService) State(ctx context.Context, caller identity.Caller) (string, int64, error) {
	return s.states.DeviceState(ctx, caller.User, caller.Device)
}
