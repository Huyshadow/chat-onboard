package identity

import "context"

// KeyService is the key directory's policy: who may publish what, who may see which devices.
type KeyService struct {
	keys    KeyDirectory
	modes   Modes
	members Membership
}

// NewKeyService builds the service over its ports.
func NewKeyService(keys KeyDirectory, modes Modes, members Membership) *KeyService {
	return &KeyService{keys: keys, modes: modes, members: members}
}

// PublishInput is one device's keys as the client sent them.
type PublishInput struct {
	IKSig, IKDH []byte
	SPKID       int64
	SPK, SPKSig []byte
	OPKs        []PreKey
}

// Publish registers the caller's device. The identity comes from the caller, never from the
// request: a client can publish keys only for itself. Key sizes and the batch size are checked
// first; a malformed request stores nothing.
func (s *KeyService) Publish(ctx context.Context, c Caller, in PublishInput) error {
	if len(in.IKSig) != keyLen || len(in.IKDH) != keyLen || len(in.SPK) != keyLen || len(in.SPKSig) != sigLen || len(in.OPKs) > MaxOPKs {
		return ErrBadRequest
	}
	for _, p := range in.OPKs {
		if len(p.Pub) != keyLen {
			return ErrBadRequest
		}
	}
	return s.keys.PublishKeys(ctx, DeviceKeys{User: c.User, Device: c.Device, IKSig: in.IKSig, IKDH: in.IKDH,
		SPKID: in.SPKID, SPK: in.SPK, SPKSig: in.SPKSig}, in.OPKs)
}

// Bundles returns every device bundle of user (or just device when set), each with a popped
// one-time prekey. ErrNoDevice when the user has published nothing.
func (s *KeyService) Bundles(ctx context.Context, user, device string) ([]DeviceBundle, error) {
	if user == "" {
		return nil, ErrBadRequest
	}
	return s.keys.Bundles(ctx, user, device)
}

// Devices lists a user's device identities (no prekeys, nothing popped).
func (s *KeyService) Devices(ctx context.Context, user string) ([]DeviceKeys, error) {
	return s.keys.Devices(ctx, user)
}

// Count is how many one-time prekeys the caller's device has left.
func (s *KeyService) Count(ctx context.Context, c Caller) (int, error) {
	return s.keys.PreKeyCount(ctx, c.User, c.Device)
}

// ConvKeys is a conversation's mode and the identity of every member device.
type ConvKeys struct {
	E2EE    bool
	Since   int64
	Devices []DeviceKeys
}

// member checks conv is a real id and the caller is in it. A non-member gets ErrNotMember, which
// the adapter answers like an unknown conversation.
func (s *KeyService) member(ctx context.Context, c Caller, conv int64) error {
	if conv <= 0 {
		return ErrBadRequest
	}
	in, err := s.members.IsMember(ctx, conv, c.User)
	if err != nil {
		return err
	}
	if !in {
		return ErrNotMember
	}
	return nil
}

// Conv lists the conversation's mode and member devices (members only).
func (s *KeyService) Conv(ctx context.Context, c Caller, conv int64) (ConvKeys, error) {
	if err := s.member(ctx, c, conv); err != nil {
		return ConvKeys{}, err
	}
	since, on, err := s.modes.E2EESince(ctx, conv)
	if err != nil {
		return ConvKeys{}, err
	}
	devs, err := s.keys.ConvDevices(ctx, conv)
	if err != nil {
		return ConvKeys{}, err
	}
	return ConvKeys{E2EE: on, Since: since, Devices: devs}, nil
}

// Enable switches the conversation to E2EE from the next seq (members only; idempotent, one-way)
// and returns the seq it holds from.
func (s *KeyService) Enable(ctx context.Context, c Caller, conv int64) (int64, error) {
	if err := s.member(ctx, c, conv); err != nil {
		return 0, err
	}
	return s.modes.EnableE2EE(ctx, conv)
}
