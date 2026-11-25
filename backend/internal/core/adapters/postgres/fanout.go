package postgres

import (
	"context"
	"errors"

	appfanout "github.com/huydang/backend/internal/core/application/fanout"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/queue"
	"github.com/jackc/pgx/v5"
)

// DeviceLister names the target devices of a conversation (the membership cache in production).
type DeviceLister func(ctx context.Context, conv int64) ([]queue.Device, error)

// Fanout is the durable side of the v2 fan-out worker: fanout_tasks in, device_queue rows out.
type Fanout struct {
	p       *Pool
	devices DeviceLister
}

var _ appfanout.Drainer = (*Fanout)(nil)

// NewFanout returns the drainer over p; devices resolves a chat's target devices.
func NewFanout(p *Pool, devices DeviceLister) *Fanout { return &Fanout{p: p, devices: devices} }

// Pending lists the partitions that have tasks. Cheap: one scan of the (small) task index.
func (f *Fanout) Pending(ctx context.Context) ([]int, error) {
	rows, err := f.p.pgx.Query(ctx, `SELECT DISTINCT part FROM fanout_tasks ORDER BY part`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[int])
}

type task struct {
	id, conv, serverID int64
	kind               string
	rev                *int64
}

// Drain is ONE transaction on partition part, in this order:
//
//  1. Lock the partition's fanout_partition row FOR UPDATE SKIP LOCKED. Another core holding it
//     means locked=false at once (no wait): that core is the partition's appender right now. The
//     lock is the fence: it lives and dies with the holder's connection, so a core that dies
//     mid-drain loses it with its uncommitted work, and the next core redoes the tasks.
//  2. Read up to limit tasks in task_id order: the order the saves committed their tasks.
//  3. For each task, each target device of THIS partition (a message skips its sending device):
//     last_action_id + 1 on the device's head (created if missing), and the device_queue row
//     with that action_id. One appender per partition, so a device's ids follow task order with
//     no hole.
//  4. Delete the tasks, commit. Only then does the caller push.
func (f *Fanout) Drain(ctx context.Context, part, limit int) ([]appfanout.Appended, bool, error) {
	tx, err := f.p.pgx.Begin(ctx)
	if err != nil {
		return nil, false, err
	}
	defer tx.Rollback(ctx)

	var locked int
	err = tx.QueryRow(ctx, `SELECT part FROM fanout_partition WHERE part = $1 FOR UPDATE SKIP LOCKED`, part).Scan(&locked)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	rows, err := tx.Query(ctx,
		`SELECT task_id, conv_id, server_id, kind, rev FROM fanout_tasks WHERE part = $1 ORDER BY task_id LIMIT $2`, part, limit)
	if err != nil {
		return nil, false, err
	}
	tasks, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (task, error) {
		var t task
		err := r.Scan(&t.id, &t.conv, &t.serverID, &t.kind, &t.rev)
		return t, err
	})
	if err != nil || len(tasks) == 0 {
		return nil, true, err
	}

	var out []appfanout.Appended
	at := map[queue.Device]int{} // device → its index in out
	ids := make([]int64, len(tasks))
	for i, t := range tasks {
		ids[i] = t.id
		e, sender, err := loadEntry(ctx, tx, t)
		if err != nil {
			return nil, false, err
		}
		devs, err := f.devices(ctx, t.conv)
		if err != nil {
			return nil, false, err
		}
		for _, d := range devs {
			if queue.PartitionOf(d.User, d.Device) != part || (t.kind == queue.KindMsg && d == sender) {
				continue
			}
			if err := tx.QueryRow(ctx,
				`INSERT INTO device_queue_head (user_id, device_id, last_action_id) VALUES ($1, $2, 1)
				 ON CONFLICT (user_id, device_id) DO UPDATE SET last_action_id = device_queue_head.last_action_id + 1
				 RETURNING last_action_id`, d.User, d.Device).Scan(&e.ActionID); err != nil {
				return nil, false, err
			}
			if _, err := tx.Exec(ctx,
				`INSERT INTO device_queue (user_id, device_id, action_id, kind, conv_id, server_id, rev)
				 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
				d.User, d.Device, e.ActionID, t.kind, t.conv, t.serverID, t.rev); err != nil {
				return nil, false, err
			}
			n, ok := at[d]
			if !ok {
				n = len(out)
				at[d] = n
				out = append(out, appfanout.Appended{Device: d})
			}
			out[n].Entries = append(out[n].Entries, e)
		}
	}
	if _, err := tx.Exec(ctx, `DELETE FROM fanout_tasks WHERE task_id = ANY($1)`, ids); err != nil {
		return nil, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, false, err
	}
	return out, true, nil
}

// loadEntry reads what a task's entries point at, and the device that sent it. The message row
// is read for both kinds: a 'react' entry is about a message (its change is added in step 5).
func loadEntry(ctx context.Context, tx pgx.Tx, t task) (queue.Entry, queue.Device, error) {
	m, err := scanMessage(tx.QueryRow(ctx,
		`SELECT `+msgColumns+` FROM messages WHERE conv_id = $1 AND server_id = $2`, t.conv, t.serverID))
	if err != nil {
		return queue.Entry{}, queue.Device{}, err
	}
	e := queue.Entry{Kind: t.kind, ConvID: t.conv, ServerID: t.serverID}
	if t.rev != nil {
		e.Rev = *t.rev
	}
	if t.kind == queue.KindMsg {
		e.Msg = &chat.Message{}
		*e.Msg = m
	}
	return e, queue.Device{User: m.Sender, Device: m.SenderDevice}, nil
}
