package proto

import "fmt"

// The core → CS contract (ZL-M6, audit A2). It used to live in internal/fanout (Envelope,
// Channel) and internal/router (the identity headers), so the CS imported both and, through
// them, the store, the sequencer and pgx: a connection server linked against a database driver it
// never uses. Everything two processes agree on belongs here, next to the frames.

// Headers the CS sets on every core call after it authenticated the socket. The core trusts them
// because only the CS (and, since ZL-M3, a client on loopback for /media) can reach it.
const (
	HeaderUser   = "X-Chat-User"
	HeaderDevice = "X-Chat-Device"
	// HeaderSig (ZL-M7 A9) is "<unix ts>.<hex HMAC>" over the identity, method, path and time,
	// set by the CS (and by a forwarding core) when CHAT_AUTH_SECRET is configured.
	HeaderSig = "X-Chat-Sig"
)

// Target is one device that should receive a message.
type Target struct {
	User   string `json:"user"`
	Device string `json:"device"`
}

// Envelope is the payload on a CS channel: queue entries per device, SYNC_NEEDED, or a receipt for
// it, the "batch per node" RPC of edge ⑪.
type Envelope struct {
	Targets []Target `json:"targets,omitempty"`
	// Pushes (v5) are queue entries for devices on this CS node, each device its own entries:
	// one message has a different action_id in every device's queue.
	Pushes []DevicePush `json:"pushes,omitempty"`
	// SyncNeeded (v5) lists devices on this node that fell far behind: the CS sends them
	// SYNC_NEEDED and they PULL, instead of a burst of PUSH frames.
	SyncNeeded []Target    `json:"sync_needed,omitempty"`
	Receipt    *ReceiptMsg `json:"receipt,omitempty"` // ZL-M4: a RECEIPT for Targets
	Trace      string      `json:"trace,omitempty"`   // ZL-M7 A19: the SEND's traceparent, so the delivering CS can log it
}

// DevicePush is one device's new queue entries, in action_id order.
type DevicePush struct {
	User    string       `json:"user"`
	Device  string       `json:"device"`
	Entries []QueueEntry `json:"entries"`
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
