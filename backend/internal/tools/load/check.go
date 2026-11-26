package load

import (
	"context"
	"maps"
	"slices"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/jackc/pgx/v5"
)

// check accounts for every ACKed message after the drain. A delivery that never came live is
// looked up with SYNC, exactly as a real client repairs a gap; only what SYNC can't return
// either is "lost". Then the Postgres Log must hold at least every ACKed message: an ACK is a
// promise that the message is durable.
func (r *runner) check(ctx context.Context) Check {
	var c Check
	r.mu.Lock()
	seqs := make(map[int64]map[int64]int, len(r.seqs))
	for conv, s := range r.seqs {
		seqs[conv] = maps.Clone(s) // a late ACK may still be landing in r.seqs
		c.Acked += int64(len(s))
	}
	r.mu.Unlock()
	c.Owed = c.Acked * int64(r.cfg.ConvSize-1)
	c.Duplicates = r.duplicates.Load()
	c.Failed = r.failed.Load()
	c.Disconnects = r.disconnects.Load()
	for i := range r.steps {
		c.Unacked += r.backlog(i)
	}

	for _, d := range r.devices {
		var missing []int64
		owed := 0
		d.mu.Lock()
		for seq, from := range seqs[d.conv] {
			if from == d.idx {
				continue
			}
			owed++
			if !d.got[seq] {
				missing = append(missing, seq)
			}
		}
		d.mu.Unlock()
		c.Live += int64(owed - len(missing))
		if len(missing) == 0 {
			continue
		}
		found := d.repair(ctx, missing)
		c.ViaSync += found
		c.Lost += int64(len(missing)) - found
	}

	if conn, err := pgx.Connect(ctx, r.cfg.PG); err == nil {
		end := r.base + int64(r.cfg.Users/r.cfg.ConvSize)
		conn.QueryRow(ctx, `SELECT count(*) FROM messages WHERE conv_id >= $1 AND conv_id < $2`, r.base, end).Scan(&c.LogRows)
		conn.QueryRow(ctx, `SELECT count(*) FROM outbox WHERE conv_id >= $1 AND conv_id < $2`, r.base, end).Scan(&c.OutboxLeft)
		conn.Close(ctx)
	} else {
		c.LogRows = -1
	}
	c.OK = c.Lost == 0 && c.Unacked == 0 && c.Failed == 0 && c.LogRows >= c.Acked
	return c
}

// repair SYNCs the device's conversation from just before its first missing seq, page by page,
// and returns how many of the missing seqs SYNC returned.
func (d *device) repair(ctx context.Context, missing []int64) int64 {
	slices.Sort(missing)
	want := map[int64]bool{}
	for _, s := range missing {
		want[s] = true
	}
	var found int64
	from := missing[0] - 1
	for from < missing[len(missing)-1] {
		page, err := d.syncFrom(ctx, from)
		if err != nil || len(page.Messages) == 0 {
			break
		}
		for _, m := range page.Messages {
			if want[m.ServerID] {
				delete(want, m.ServerID)
				found++
			}
		}
		from = page.Messages[len(page.Messages)-1].ServerID
		if !page.More && len(page.Messages) < proto.SyncPageSize {
			break
		}
	}
	return found
}

// Summary is a latency distribution. Percentiles are exact (a sort), not estimated: a step holds
// at most a few hundred thousand samples, and an exact p99 is easier to trust while learning.
type Summary struct {
	N   int           `json:"n"`
	P50 time.Duration `json:"p50_ns"`
	P95 time.Duration `json:"p95_ns"`
	P99 time.Duration `json:"p99_ns"`
	Max time.Duration `json:"max_ns"`
}

func summarize(xs []time.Duration) Summary {
	if len(xs) == 0 {
		return Summary{}
	}
	s := slices.Clone(xs)
	slices.Sort(s)
	at := func(p float64) time.Duration {
		i := int(p*float64(len(s))+0.999999) - 1
		return s[max(0, min(i, len(s)-1))]
	}
	return Summary{N: len(s), P50: at(0.50), P95: at(0.95), P99: at(0.99), Max: s[len(s)-1]}
}
