// Package fanout is the v2 fan-out worker (diagram "Send/sync/receipts v2": "fan-out worker split
// by device_id, 1 appender per device → in order"). A save leaves fanout_tasks rows; the worker
// turns them into per-device queue entries numbered by action_id, then pushes them to the devices
// that are online. The queue is the truth: a push that is lost is found again by VERIFY or PULL.
//
// Nothing here knows Postgres or Redis; the adapters implement the ports in this file.
package fanout

import (
	"context"

	"github.com/huydang/backend/internal/domain/queue"
)

// Appended is what one drain added to one device's queue, in action_id order.
type Appended struct {
	Device  queue.Device
	Entries []queue.Entry
}

// Drainer is the durable side. Drain runs ONE transaction on partition part: it takes the
// partition's row lock without waiting (locked=false: another core holds it, try later), turns up
// to limit tasks into queue entries in task order and deletes them. What it returns is committed.
// Pending lists the partitions that have tasks, for the poll.
type Drainer interface {
	Drain(ctx context.Context, part, limit int) (out []Appended, locked bool, err error)
	Pending(ctx context.Context) ([]int, error)
}

// Pusher is the live side, best effort: Push sends each device its new entries (PUSH), SyncNeeded
// tells devices to PULL instead, Heads records each device's newest action_id for the PONG.
type Pusher interface {
	Push(ctx context.Context, a []Appended) error
	SyncNeeded(ctx context.Context, d []queue.Device) error
	Heads(ctx context.Context, a []Appended) error
}
