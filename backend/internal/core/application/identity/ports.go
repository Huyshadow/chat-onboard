package identity

import "context"

// KeyDirectory is the published keys in durable storage.
type KeyDirectory interface {
	// PublishKeys registers or replaces a device's identity and signed prekey, and adds one-time
	// prekeys. Replacing the identity is how a reinstalled app shows up, and exactly what a safety
	// number change warns about. On a NEW identity the device's old one-time prekeys are deleted:
	// their private halves died with the old install, and handing them out would make every new
	// session to this device fail (review #4). A prekey id that already exists is replaced too.
	PublishKeys(ctx context.Context, k DeviceKeys, opks []PreKey) error

	// Bundles returns one bundle per device of user, each with a one-time prekey popped from the
	// directory. The pop is DELETE … FOR UPDATE SKIP LOCKED RETURNING: two initiators fetching at
	// the same instant get different prekeys, never the same one, because an OTPK used twice is no
	// longer one-time. device "" means every device of user; otherwise only that one. ErrNoDevice
	// when the user has none.
	Bundles(ctx context.Context, user, device string) ([]DeviceBundle, error)

	// Devices lists a user's published devices without popping anything: what a safety number is
	// computed over.
	Devices(ctx context.Context, user string) ([]DeviceKeys, error)

	// PreKeyCount is how many one-time prekeys a device has left; the client refills when low.
	PreKeyCount(ctx context.Context, user, device string) (int, error)

	// ConvDevices lists the published identity of every device of every member of conv: the set a
	// sender must hand its sender key to. This is the point where a client trusts the server.
	ConvDevices(ctx context.Context, conv int64) ([]DeviceKeys, error)
}

// Mailbox is the sealed mail in durable storage.
type Mailbox interface {
	// PostMail queues sealed items for devices, all or none.
	PostMail(ctx context.Context, items []Mail) error

	// FetchMail returns a device's queued items, oldest first. They stay until AckMail: a client
	// that crashes after fetching but before storing the keys fetches them again.
	FetchMail(ctx context.Context, user, device string) ([]Mail, error)

	// AckMail deletes exactly the listed items of a device. Not "everything up to the highest id":
	// a bigserial id is taken at INSERT but becomes visible at COMMIT, so id 10 can commit after
	// id 11. A device that fetched [11] and deleted "≤ 11" would erase 10 unread, and the sender
	// key inside it would be lost for good (found in the ZL-M7 branch review).
	AckMail(ctx context.Context, user, device string, ids []int64) error
}

// Modes is the per-conversation encryption mode. It satisfies appchat.EncryptionModes.
type Modes interface {
	// EnableE2EE switches conv to end-to-end encryption from the next message on: the current
	// last seq is recorded, and every later SEND must be sealed. It is one-way (there is no
	// "disable", since a server that could silently switch a conversation back to plaintext would
	// defeat the point) and idempotent.
	EnableE2EE(ctx context.Context, conv int64) (since int64, err error)

	// E2EESince reports whether conv is end-to-end encrypted and since which seq.
	E2EESince(ctx context.Context, conv int64) (since int64, on bool, err error)
}

// Membership answers "is this user in the conversation?".
type Membership interface {
	IsMember(ctx context.Context, convID int64, user string) (bool, error)
}
