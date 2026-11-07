package proto

// Wire shapes of the E2EE key directory, /keys/* on every core (ZL-M7 A10, E2EE.md §4). They are
// plain bytes on purpose: the server stores and returns keys without understanding them, and
// only internal/client/adapters/e2ee (on the client) gives them meaning.

// IdentityKey is a device's public identity: an Ed25519 signing key and an X25519 DH key.
type IdentityKey struct {
	Sign []byte `json:"sign"`
	DH   []byte `json:"dh"`
}

// PreKeyPub is one public one-time prekey.
type PreKeyPub struct {
	ID  uint32 `json:"id"`
	Pub []byte `json:"pub"`
}

// PublishKeysReq registers this device (the caller) and adds one-time prekeys.
type PublishKeysReq struct {
	Identity IdentityKey `json:"identity"`
	SPKID    uint32      `json:"spk_id"`
	SPK      []byte      `json:"spk"`
	SPKSig   []byte      `json:"spk_sig"`
	OPKs     []PreKeyPub `json:"opks"`
}

// KeyBundle is one device's bundle: what X3DH needs to open a session to it.
type KeyBundle struct {
	User     string      `json:"user"`
	Device   string      `json:"device"`
	Identity IdentityKey `json:"identity"`
	SPKID    uint32      `json:"spk_id"`
	SPK      []byte      `json:"spk"`
	SPKSig   []byte      `json:"spk_sig"`
	OPK      *PreKeyPub  `json:"opk,omitempty"`
}

// BundleReq asks for User's device bundles: every device, or only Device when set (which pops
// one one-time prekey instead of one per device).
type BundleReq struct {
	User   string `json:"user"`
	Device string `json:"device,omitempty"`
}

// BundleResp lists one bundle per device.
type BundleResp struct {
	Devices []KeyBundle `json:"devices"`
}

// ConvKeysResp is GET /keys/conv/{id}: whether the conversation is E2EE (and since which seq),
// and the identity of every member device: the devices a sender must give its sender key to.
type ConvKeysResp struct {
	E2EE    bool        `json:"e2ee"`
	Since   int64       `json:"since"`
	Devices []KeyBundle `json:"devices"` // identity only: SPK fields empty, no OPK
}

// MailItem is one sealed item for a device (a sender-key distribution message).
type MailItem struct {
	ID         int64  `json:"id,omitempty"`
	ToUser     string `json:"to_user,omitempty"`
	ToDevice   string `json:"to_device,omitempty"`
	FromUser   string `json:"from_user,omitempty"`
	FromDevice string `json:"from_device,omitempty"`
	Sealed     []byte `json:"sealed"`
}

// MailReq posts items (POST /keys/mail) or is the answer to GET /keys/mail.
type MailReq struct {
	Items []MailItem `json:"items"`
}

// MailAck deletes exactly the caller's items listed in IDs (see postgres.AckMail for why not "up to").
type MailAck struct {
	IDs []int64 `json:"ids"`
}
