package chat

import "errors"

// ErrIDReused means a device reused one client_msg_id for a different conversation. That is
// a client bug; answering with the other conversation's ACK would corrupt the client's
// cursor for that conversation, so the request is refused instead.
var ErrIDReused = errors.New("store: client_msg_id already used in another conversation")

// ErrNotAllowed means a recall broke a rule: not the caller's message, older than
// RecallWindow, already recalled, itself a recall, or no such message in this conversation. One
// error for all of them, so a refusal doesn't reveal whether a server_id exists.
var ErrNotAllowed = errors.New("store: recall not allowed")

// ErrUserDisabled and ErrDeviceRevoked (ZL-M9) mean the sender's account or device was switched
// off. Both are final: the core answers 403 and a v1 client drops the message.
var (
	ErrUserDisabled  = errors.New("store: user disabled")
	ErrDeviceRevoked = errors.New("store: device revoked")
)

// ErrAttachmentUnusable: a claimed attachment is not the sender's to use: no such file, not
// uploaded yet, quarantined, or not readable by the sender. One error for all of them, so a
// refusal doesn't reveal which ids exist.
var ErrAttachmentUnusable = errors.New("attachment not usable")
