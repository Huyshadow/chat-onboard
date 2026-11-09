package chat

// Private rules the external tests pin directly.
var (
	StatusFor      = statusFor
	ErrorFromOwner = errorFromOwner
	PageByBytes    = pageByBytes
	ValidSend      = validSend
)

// Limits of validSend, so a test can build the exact boundary value.
const (
	MaxClientID = maxClientID
	MaxSealed   = maxSealed
)
