// Package queue is the per-device delivery queue of v2 (diagram "Send/sync/receipts v2"): every
// device has its own list of entries numbered by action_id 1, 2, 3… with no holes, appended by the
// fan-out worker after the save. A device keeps one cursor over it for messages and reactions.
package queue

import (
	"hash/fnv"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

// Partitions is how many fan-out partitions the devices are split into (fanout_partition rows).
// One appender per partition at a time keeps every device's action_ids in order.
const Partitions = 16

// Entry kinds.
const (
	KindMsg   = "msg"
	KindReact = "react"
)

// Device is one device of one user: the owner of a queue.
type Device struct{ User, Device string }

// PartitionOf is the fan-out partition of a device: the top 4 bits of fnv-32a over user, a zero
// byte, device. Not `% 16`: FNV's low 4 bits depend only on the low 4 bits of each input byte, so
// "ab"+"c" and "a"+"bc" (and "alice"/"alicq") would always share a partition.
func PartitionOf(user, device string) int {
	h := fnv.New32a()
	h.Write([]byte(user))
	h.Write([]byte{0})
	h.Write([]byte(device))
	return int(h.Sum32() >> 28) // 2^32 / 16 = Partitions
}

// Range is the action_ids From..To, both included.
type Range struct{ From, To int64 }

// Entry is one queue entry with what it points at: the message for KindMsg, the reaction change
// for KindReact (Rev = that change's rev).
type Entry struct {
	ActionID int64
	Kind     string
	ConvID   int64
	ServerID int64
	Rev      int64
	Msg      *chat.Message
	React    *reaction.Change
}
