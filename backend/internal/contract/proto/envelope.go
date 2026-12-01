package proto

import "fmt"

// The core → CS contract (ZL-M6, audit A2). It used to live in internal/fanout (Envelope,
// Channel) and internal/router (the identity headers), so the CS imported both and, through
// them, the store, the sequencer and pgx: a connection server linked against a database driver it
// never uses. Everything two processes agree on belongs here, next to the frames.

// Headers the CS sets on every core call after it authenticated the socket. The core trusts them
// because only the CS (and, since ZL-M3, a client on loopback for /media) can reach it.
const (
	HeaderUser      = "X-Chat-User"
	HeaderDevice    = "X-Chat-Device"
	HeaderForwarded = "X-Chat-Forwarded" // set by a core forwarding a SEND to the owner
	// HeaderSig (ZL-M7 A9) is "<unix ts>.<hex HMAC>" over the identity, method, path and time,
	// set by the CS (and by a forwarding core) when CHAT_AUTH_SECRET is configured.
	HeaderSig = "X-Chat-Sig"
)

// Target is one device that should receive a message. Pts and PtsCount (v5) are where the
// message landed in THIS target's user's log: the CS pushes it to the device as an Update at that
// pts. They are 0 for a receipt, which is not in the log.
type Target struct {
	User     string `json:"user"`
	Device   string `json:"device"`
	Pts      int64  `json:"pts,omitempty"`
	PtsCount int64  `json:"pts_count,omitempty"`
}

// Envelope is the payload on a CS channel: one message plus every device on that CS that needs
// it, the "batch per node" RPC of edge ⑪.
//
// Kind (v5) is the update kind of Msg ("message" or "recall"); with each target's pts it makes the
// Update the CS pushes. The message itself travels once per node, not once per target.
type Envelope struct {
	Targets []Target    `json:"targets"`
	Msg     Message     `json:"msg"`
	Kind    string      `json:"kind,omitempty"`
	Receipt *ReceiptMsg `json:"receipt,omitempty"` // ZL-M4: set instead of Msg for a RECEIPT
	Update  *Update     `json:"update,omitempty"`  // v1/3: set instead of Msg for a log update with no message (my READ); each target's pts is its own
	// Signal (v10) is set instead of Msg for a REACT_SIGNAL: the CS writes it to every target (they
	// carry no pts, a signal is not in the log). Members is the conversation's active member count, so
	// the CS can throttle a big group's signals without asking anyone.
	Signal  *ReactSignalMsg `json:"signal,omitempty"`
	Members int             `json:"members,omitempty"`
	Trace   string          `json:"trace,omitempty"` // ZL-M7 A19: the SEND's traceparent, so the delivering CS can log it
}

// Channel names the pub/sub channel a CS node listens on in Redis DB 0 (the demo's).
func Channel(node string) string {
	return ChannelIn(0, node)
}

// ChannelIn names the pub/sub channel a CS node listens on when its Redis client uses DB db.
// Fan-out and the CS both call it, so the naming rule lives in exactly one place.
//
// The DB number is part of the name because Redis pub/sub ignores SELECT: channels are global
// to the server. Before, a test CS named cs-1 on DB 1 made the demo's cs-1 on DB 0 refuse to
// start ("a live CS already uses node name"), and a test core's fan-out to cs:cs-1 reached the
// demo's sockets (found while running `chat sim` next to `go test`). DB 0 keeps the old names.
func ChannelIn(db int, node string) string {
	if db == 0 {
		return "cs:" + node
	}
	return fmt.Sprintf("cs:%d:%s", db, node)
}
