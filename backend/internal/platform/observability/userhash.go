// Package observability holds what the metrics and trace packages beside it share: the rules for what
// a log line or an event may say about a user.
package observability

import (
	"crypto/sha256"
	"encoding/hex"
)

// UserHash is the first 12 hex characters of sha256(user): how a user id appears in a log line or a
// test event (react.pull, the client's observe events). It lets a person follow one user through the
// logs without the id itself being written, and it is the same recipe on every side so the lines
// join. It is a correlation aid, not anonymisation: a small id space can be guessed back.
func UserHash(user string) string {
	sum := sha256.Sum256([]byte(user))
	return hex.EncodeToString(sum[:])[:12]
}
