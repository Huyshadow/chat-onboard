package tcp

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
)

// httpTimeout bounds one getDifference or history call.
const httpTimeout = 10 * time.Second

// Difference starts GET /difference?pts= on the core's HTTP base (HELLO_OK.media) and hands the
// answer to the engine as an event. It returns at once; errOffline when no base is known yet.
// more marks a continuation page of the same catch-up (X-Difference-Continue), which the server
// does not rate-limit.
func (c *Conn) Difference(pts int64, more bool) error {
	base := c.Media()
	if base == "" {
		return errOffline
	}
	return c.spawn(func(ctx context.Context) {
		var r proto.DifferenceResult
		retry, err := c.get(ctx, base+"/difference?pts="+strconv.FormatInt(pts, 10), more, &r)
		if err != nil {
			if ctx.Err() != nil { // the client is quitting: no failure to report, no retry to arm
				return
			}
			c.h.Handle(application.DifferenceFailed{Err: err.Error(), RetryAfter: retry})
			return
		}
		ev := application.DifferenceResult{Pts: r.Pts, More: r.More, Receipts: toReceipts(r.Receipts)}
		for _, u := range r.Updates {
			ev.Updates = append(ev.Updates, toUpdate(u))
		}
		if r.TooFar != nil {
			tf := &chat.TooFar{Pts: r.TooFar.Pts}
			for _, h := range r.TooFar.Convs {
				tf.Convs = append(tf.Convs, chat.ConvHead{ConvID: h.ConvID, LastServerID: h.LastServerID, ReadID: h.ReadID, LastTS: h.LastTS})
			}
			ev.TooFar = tf
		}
		c.h.Handle(ev)
	})
}

// History starts GET /history?conv_id= (the newest page) and hands the answer to the engine.
func (c *Conn) History(conv int64) error {
	base := c.Media()
	if base == "" {
		return errOffline
	}
	return c.spawn(func(ctx context.Context) {
		var r proto.HistoryResult
		if _, err := c.get(ctx, base+"/history?conv_id="+strconv.FormatInt(conv, 10), false, &r); err != nil {
			if ctx.Err() != nil {
				return
			}
			c.out.Printf("! history of conv %d: %v", conv, err)
			return
		}
		ev := application.HistoryResult{ConvID: r.ConvID, Receipts: toReceipts(r.Receipts)}
		for _, m := range r.Messages {
			ev.Messages = append(ev.Messages, toMessage(m))
		}
		c.h.Handle(ev)
	})
}

// spawn runs one catch-up call on its own goroutine, tied to Run: it gets Run's context (quitting
// aborts the HTTP request) and Run waits for it. errOffline when Run is not running, like a
// command with no socket.
func (c *Conn) spawn(call func(ctx context.Context)) error {
	c.mu.Lock()
	ctx := c.runCtx
	if ctx == nil || ctx.Err() != nil {
		c.mu.Unlock()
		return errOffline
	}
	c.calls.Add(1)
	c.mu.Unlock()
	go func() {
		defer c.calls.Done()
		call(ctx)
	}()
	return nil
}

// get calls one catch-up endpoint as this device: the device token as a Bearer when auth is on,
// the identity headers otherwise (the core trusts them on loopback). A 429 returns the server's
// Retry-After.
func (c *Conn) get(ctx context.Context, u string, more bool, out any) (time.Duration, error) {
	ctx, cancel := context.WithTimeout(ctx, httpTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set(proto.HeaderUser, c.cfg.User)
	req.Header.Set(proto.HeaderDevice, c.cfg.Device)
	if c.cfg.Token != "" {
		req.Header.Set("Authorization", "Bearer "+c.cfg.Token)
	}
	if more {
		req.Header.Set(proto.HeaderDifferenceContinue, "1")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusTooManyRequests {
		secs, _ := strconv.Atoi(resp.Header.Get("Retry-After"))
		return time.Duration(max(secs, 1)) * time.Second, fmt.Errorf("rate limited")
	}
	if resp.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("%s: HTTP %d", u, resp.StatusCode)
	}
	return 0, json.NewDecoder(resp.Body).Decode(out)
}

func toReceipts(in []proto.ReceiptMsg) []chat.ReceiptState {
	var out []chat.ReceiptState
	for _, rc := range in {
		out = append(out, toReceipt(rc))
	}
	return out
}
