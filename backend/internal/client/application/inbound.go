package application

import (
	"sort"
	"sync"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
)

// The receive side (v5, spec §6.1): every update of this user's log, pushed (MSG_BATCH), ACKed
// (our own sends) or fetched (getDifference), goes through one queue that applies them strictly in
// pts order. An update at pts P with count C applies when the device is at P-C; further ahead it
// is held. A gap that is still open after GapWait means a push was lost: the device calls
// getDifference from its pts. SYNC_NEEDED, a reconnect and the `sync` command do the same.
//
// One getDifference at a time: pushes that arrive meanwhile wait in the queue and apply after
// the page that fills the gap (anything the page already covered is dropped by pts).

// GapWait is how long a gap may stay open before getDifference (spec §11 D4: the CS's reorder
// buffer holds 200 ms and the outbox sweeper redelivers after 200 ms, so a real loss outlives
// both). A variable so tests can shrink it.
var GapWait = 500 * time.Millisecond

// inbound is the queue's state. mu serializes everything that applies updates: the read loop and
// the HTTP answers run on different goroutines.
type inbound struct {
	mu      sync.Mutex
	held    []chat.Update // updates past a gap, sorted by pts
	diffing bool          // a getDifference (or its next pages) is in flight
	gap     *time.Timer   // armed while a gap is open
	stopped bool
}

// receive queues updates and applies whatever is now contiguous.
func (e *Engine) receive(us []chat.Update) {
	e.in.mu.Lock()
	defer e.in.mu.Unlock()
	for _, u := range us {
		e.hold(u)
	}
	e.drain()
}

// hold inserts u into the held list unless the device already has it. The caller holds in.mu.
func (e *Engine) hold(u chat.Update) {
	if u.Pts <= e.st.GetPts() {
		return
	}
	i := sort.Search(len(e.in.held), func(i int) bool { return e.in.held[i].Pts >= u.Pts })
	if i < len(e.in.held) && e.in.held[i].Pts == u.Pts {
		return
	}
	e.in.held = append(e.in.held, chat.Update{})
	copy(e.in.held[i+1:], e.in.held[i:])
	e.in.held[i] = u
}

// drain applies the held updates that are contiguous with the device's pts, then arms the gap
// timer if one is still open. The caller holds in.mu.
func (e *Engine) drain() {
	moved := false
	for len(e.in.held) > 0 {
		u, pts := e.in.held[0], e.st.GetPts()
		if u.Pts-u.PtsCount > pts {
			break
		}
		e.in.held = e.in.held[1:]
		if u.Pts <= pts {
			continue
		}
		e.apply(u)
		e.st.SetPts(u.Pts)
		moved = true
	}
	if moved {
		e.st.SaveLazy() // a lost pts only means one more getDifference
	}
	switch {
	case len(e.in.held) == 0 && e.in.gap != nil:
		e.in.gap.Stop()
		e.in.gap = nil
	case len(e.in.held) > 0 && e.in.gap == nil && !e.in.diffing && !e.in.stopped:
		e.in.gap = time.AfterFunc(GapWait, e.gapExpired)
	}
}

// gapExpired runs when a gap stayed open for GapWait: the missing update is not coming as a push.
func (e *Engine) gapExpired() {
	e.in.mu.Lock()
	defer e.in.mu.Unlock()
	e.in.gap = nil
	if len(e.in.held) > 0 {
		e.out.Printf("· gap in my update log: have pts %d, next held is %d → getDifference", e.st.GetPts(), e.in.held[0].Pts)
		e.startDifference()
	}
}

// apply shows one update. The caller holds in.mu.
func (e *Engine) apply(u chat.Update) {
	switch u.Kind {
	case chat.UpdateMessage, chat.UpdateRecall:
		if u.Message != nil {
			e.accept(*u.Message, true)
			return
		}
		// Our own ACK, or a message whose row is gone: only the cursor moves.
		e.accept(chat.Message{ConvID: u.ConvID, ServerID: u.ServerID, Sender: e.opt.User, SenderDevice: e.opt.Device}, false)
	case "conv", "member_add", "member_remove":
		e.out.Printf("· conv %d: %s", u.ConvID, u.Kind)
	}
}

// Sync asks for everything this device missed (getDifference from its pts), unless a catch-up is
// already running.
func (e *Engine) Sync() {
	e.in.mu.Lock()
	defer e.in.mu.Unlock()
	e.startDifference()
}

// startDifference starts one getDifference. The caller holds in.mu.
func (e *Engine) startDifference() {
	if e.in.diffing || e.in.stopped {
		return
	}
	if e.in.gap != nil {
		e.in.gap.Stop()
		e.in.gap = nil
	}
	e.in.diffing = true
	if err := e.cmds.Difference(e.st.GetPts(), false); err != nil {
		e.in.diffing = false // offline: Connected starts one
	}
}

// onDifference applies one getDifference page.
//
//   - TooFar (a new device, or one behind what the server keeps): take the snapshot's pts and
//     reload every conversation whose head moved past this device's cursor from history.
//   - Otherwise the page's updates apply in order (the server's page is the log itself, so they
//     apply even across a hole it no longer holds) and pts moves to the page's pts. More: ask for
//     the next page at once.
func (e *Engine) onDifference(r DifferenceResult) {
	e.in.mu.Lock()
	defer e.in.mu.Unlock()
	if r.TooFar != nil {
		e.out.Printf("· too far behind: reloading from pts %d (%d conversations)", r.TooFar.Pts, len(r.TooFar.Convs))
		e.st.ResetPts(r.TooFar.Pts)
		for _, c := range r.TooFar.Convs {
			e.out.Printf("  conv %d: last #%d, read #%d (this device has #%d)", c.ConvID, c.LastServerID, c.ReadID, e.st.Cursor(c.ConvID))
			if c.LastServerID > e.st.Cursor(c.ConvID) {
				e.cmds.History(c.ConvID)
			}
		}
		e.st.SaveLazy()
		e.endDifference()
		return
	}
	for _, u := range r.Updates {
		if u.Pts > e.st.GetPts() {
			e.apply(u)
			e.st.SetPts(u.Pts)
		}
	}
	e.st.SetPts(r.Pts)
	for _, rc := range r.Receipts {
		e.out.Receipt(rc)
	}
	e.st.SaveLazy()
	if r.More {
		if e.cmds.Difference(e.st.GetPts(), true) == nil {
			return
		}
	}
	e.endDifference()
}

// endDifference closes a catch-up and applies the pushes that waited for it. The caller holds
// in.mu.
func (e *Engine) endDifference() {
	e.in.diffing = false
	e.drain()
}

// onDifferenceFailed retries the catch-up after the server's wait (rate limited) or a backoff.
func (e *Engine) onDifferenceFailed(f DifferenceFailed) {
	e.out.Printf("! getDifference failed: %s", f.Err)
	wait := max(f.RetryAfter, e.opt.RetryBackoff(0))
	e.in.mu.Lock()
	e.in.diffing = false
	e.in.mu.Unlock()
	time.AfterFunc(wait, func() {
		e.mu.Lock()
		online := e.online
		e.mu.Unlock()
		if online {
			e.Sync()
		}
	})
}

// onHistory shows the newest page of a conversation this device was missing (after too_far).
// Older messages than the page are not loaded: the cursor jumps past them (accept says so).
func (e *Engine) onHistory(h HistoryResult) {
	e.in.mu.Lock()
	defer e.in.mu.Unlock()
	for _, m := range h.Messages {
		e.accept(m, true)
	}
	for _, rc := range h.Receipts {
		e.out.Receipt(rc)
	}
	e.st.SaveLazy()
}

// History loads the newest page of conv (the `history` command).
func (e *Engine) History(conv int64) {
	if err := e.cmds.History(conv); err != nil {
		e.out.Printf("! history: %v", err)
	}
}

// stopInbound cancels the gap timer for good.
func (e *Engine) stopInbound() {
	e.in.mu.Lock()
	defer e.in.mu.Unlock()
	e.in.stopped = true
	if e.in.gap != nil {
		e.in.gap.Stop()
		e.in.gap = nil
	}
}
