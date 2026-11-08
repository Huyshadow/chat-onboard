package postgres

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// Listen holds one connection in LISTEN on channel and calls fn with each notification's
// payload until ctx ends (returns nil) or the connection fails (returns the error, so the
// caller can reconnect). onReady is called once LISTEN is active; tests use it to avoid racing
// the first notification.
//
// The connection is taken out of the pool for good (Hijack): a LISTENing connection keeps
// receiving notifications, and handing it back to the pool would let a random query later
// inherit that subscription.
//
// NOTIFY is fire-and-forget: a notification sent while this listener is reconnecting is simply
// lost. That's why it only WAKES the sweeper early; the periodic poll is still the guarantee.
func (p *Pool) Listen(ctx context.Context, channel string, onReady func(), fn func(payload string)) error {
	pc, err := p.pgx.Acquire(ctx)
	if err != nil {
		return err
	}
	conn := pc.Hijack()
	defer conn.Close(context.Background())
	if _, err := conn.Exec(ctx, "LISTEN "+pgx.Identifier{channel}.Sanitize()); err != nil {
		return err
	}
	if onReady != nil {
		onReady()
	}
	for {
		n, err := conn.WaitForNotification(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		fn(n.Payload)
	}
}
