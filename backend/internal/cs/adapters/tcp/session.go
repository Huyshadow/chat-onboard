package tcp

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"slices"
	"sort"
	"sync"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	appsession "github.com/huydang/backend/internal/cs/application/session"
	"github.com/huydang/backend/internal/platform/observability/metrics"
)

// Push timing (v5, spec §10 F1, F5, D5).
const (
	// reorderHold is how long an update past a missing pts waits for the missing one. Two cores
	// writing to one user's log publish in either order; holding a moment lets them leave in pts
	// order, so the client almost never sees a gap (and its 500 ms gap timer almost never fires).
	reorderHold = 200 * time.Millisecond

	// syncNeededBacklog and syncNeededAfter: when this many updates have stayed unwritten to the
	// socket for longer than this (the writer is stuck: the peer stopped reading), the queued
	// updates are dropped and one SYNC_NEEDED replaces them. The queue length alone is not the
	// trigger: a burst to a healthy socket drains in milliseconds.
	syncNeededBacklog = 20
	syncNeededAfter   = time.Second

	// seenWindow bounds the pts dedupe memory: holes more than this far below the highest written
	// pts are given up on (their update, if it ever comes, is dropped; the client's gap handling
	// already fetched it with getDifference).
	seenWindow = 1024

	// maxQueuedUpdates bounds the update queue while a SYNC_NEEDED is already on its way and the
	// socket is still stuck: past it the client is cut, like a full control outbox.
	maxQueuedUpdates = 4 * sessionQueue
)

// outFrame is one frame waiting in a session's outbox.
type outFrame struct {
	typ  proto.Type
	v    any
	last bool // the writer closes the socket after this frame went out (kick, token expiry)
}

// queued is one entry of a session's update queue: a pushed update, or a filler for a pts the
// device already got another way (its own ACK), which only moves the reorder cursor.
type queued struct {
	u      proto.Update
	filler bool
	at     time.Time // when it was queued: the reorder hold and the SYNC_NEEDED age run from it
}

// syncState is where a session is in the SYNC_NEEDED cycle.
type syncState int

const (
	syncIdle    syncState = iota // normal pushes
	syncPending                  // updates were dropped; SYNC_NEEDED waits for the writer
	syncSent                     // SYNC_NEEDED written; no other until the backlog is below 20
)

// session is one device's socket on this CS (the "bảng session trong RAM" of the artifact).
type session struct {
	conn   net.Conn
	user   string
	device string
	v      int                // protocol version from HELLO
	sid    string             // account session id from the token; "" for a token without one or auth off
	expiry *time.Timer        // fires token_expired at exp+leeway; nil when auth is off
	sends  *appsession.Bucket // SEND_BATCH rate limit in messages (ZL-M6, v1/2); nil = unlimited
	reacts *appsession.Bucket // REACT rate limit in taps (v1/4), its own budget so taps never slow SENDs
	out    chan outFrame
	done   chan struct{}
	once   sync.Once
	ctx    context.Context
	cancel context.CancelFunc

	// Cursor updates (DELIVERED, READ) waiting for this socket's flusher, coalesced to the
	// highest seq per (endpoint, conversation).
	cursors *appsession.Cursors

	// The update queue (v5): pushes are not frames in out but entries here, so the writer can put
	// them in pts order, merge them into one MSG_BATCH, and drop them for a SYNC_NEEDED. Control
	// frames (ACK, ERROR, RECEIPT…) stay in out and are never dropped.
	umu   sync.Mutex
	queue []queued // sorted by pts
	// What the device has, as far as this socket knows (HELLO's pts, then every update written or
	// ACKed): every pts ≤ base, and the ranges in above (end → start, exclusive). top is the highest
	// of them. Dedupe is by these, never by top alone: an update flushed past a gap must not make
	// the missing one, arriving late from the outbox sweeper, look like a duplicate (spec §10 G8).
	base, top int64
	above     map[int64]int64
	kick      chan struct{} // wakes the writer for the queue; cap 1
	holdTimer *time.Timer   // re-kicks the writer when the oldest held update's hold ends
	ageTimer  *time.Timer   // re-checks the SYNC_NEEDED age
	sync      syncState
	syncPts   int64 // highest pts dropped for the pending SYNC_NEEDED
	closed    bool  // set by close: nothing is queued and no timer is armed after it

	// REACT_SIGNAL throttle state of the big groups this socket is in (react_signal.go).
	sigMu sync.Mutex
	sigs  map[int64]*signalState

	// beforeTake is a test hook: flushUpdates calls it between the writer's wake-up and take, so a
	// test can park the writer exactly there. nil in production.
	beforeTake func()
}

// newSession wraps an authenticated socket. pts is the device's own pts from HELLO: the reorder
// buffer holds any update past pts+1 until the ones before it arrive (or the hold ends). The
// outbox is created here, before any goroutine can enqueue into it.
func newSession(conn net.Conn, user, device string, v int, pts int64) *session {
	ctx, cancel := context.WithCancel(context.Background())
	return &session{conn: conn, user: user, device: device, v: v,
		out: make(chan outFrame, sessionQueue), done: make(chan struct{}), ctx: ctx, cancel: cancel,
		cursors: appsession.NewCursors(sessionQueue), base: pts, top: pts, above: map[int64]int64{}, kick: make(chan struct{}, 1)}
}

// enqueue queues a frame without ever blocking the caller. That property is what protects
// the node: deliverLoop serves every socket on this CS, so if it could block on one slow
// phone, every other user on the node would stop receiving messages.
//
// A full outbox means the client is not reading fast enough (bad network, frozen app). We
// cut the socket: the client reconnects and calls getDifference, and the messages are safe in the
// Log. Dropping the connection is cheaper and more honest than buffering without limit.
func (s *session) enqueue(typ proto.Type, v any) bool { return s.put(outFrame{typ: typ, v: v}) }

// enqueueDroppable queues a best-effort frame (REACT_SIGNAL): when the outbox is full it is dropped
// instead of cutting the client, because the next pull makes the same change known.
func (s *session) enqueueDroppable(typ proto.Type, v any) bool {
	select {
	case <-s.done:
		return false
	default:
	}
	select {
	case s.out <- outFrame{typ: typ, v: v}:
		return true
	default:
		return false
	}
}

// finish queues a last ERROR and closes the socket once it has been written. A plain enqueue then
// close would race the writer and drop the frame the client needs to know why it was cut.
func (s *session) finish(e proto.ErrorMsg) {
	s.put(outFrame{typ: proto.Error, v: e, last: true})
}

func (s *session) put(f outFrame) bool {
	select {
	case <-s.done:
		return false
	default:
	}
	select {
	case s.out <- f:
		return true
	default:
		// Backpressure used to be silent; now it is a warning and a counter (ZL-M6), because a
		// rising cs_outbox_full is the first sign of slow clients or an overloaded node.
		metrics.CSOutboxFull.Add(1)
		slog.Warn("session outbox full; cutting a client that reads too slowly", "user", s.user, "device", s.device)
		s.close()
		return false
	}
}

// push queues one update of this device's user's log for a MSG_BATCH. It never blocks. An update
// at or below what the device already has (a redelivery by the outbox sweeper, a duplicate fan-out)
// is dropped here: pts is the dedupe key (spec §10 G8).
func (s *session) push(u proto.Update) {
	s.queueEntry(queued{u: u, at: time.Now()})
}

// enqueueAckBatch queues an ACK_BATCH and then records the pts of each saved message (ok or dup)
// as the device's own (own). In that order: the fill can release a push held behind those pts, and
// the ACK_BATCH must reach the client before that batch (the writer writes control frames first,
// so a queued ACK_BATCH always goes ahead of it). Spec §10 F1, kept from the v1/1 ACK.
func (s *session) enqueueAckBatch(a proto.AckBatchMsg) {
	s.enqueue(proto.AckBatch, a)
	for _, it := range a.Items {
		if it.Status == proto.AckOK || it.Status == proto.AckDup {
			s.own(it.Pts, it.PtsCount)
		}
	}
}

// enqueueReactAck queues a REACT_ACK_BATCH, stamping ack_enqueued_ms with the CS's clock (react observability:
// the core's server_ts says when the batch committed, this says when the CS handed the answer to the socket).
// Like every ACK it is a control frame, never dropped for SYNC_NEEDED.
func (s *session) enqueueReactAck(a proto.ReactAckBatchMsg) {
	a.AckEnqueuedMs = time.Now().UnixMilli()
	s.enqueue(proto.ReactAckBatch, a)
}

// enqueueReadAck queues a READ_ACK (v1/3) and then records its pts as the device's own, like
// enqueueAckBatch: the reading device gets its read update in this frame, never as a push, so
// the reorder buffer must not wait for it. A control frame: never dropped for SYNC_NEEDED (F5).
func (s *session) enqueueReadAck(a proto.ReadAckMsg) {
	s.enqueue(proto.ReadAck, a)
	s.own(a.Pts, a.PtsCount)
}

// own records that the device got the update at pts through its own ACK (the sending device gets
// no push of its own message), so the reorder buffer does not wait for a push that never comes.
func (s *session) own(pts, count int64) {
	if pts <= 0 {
		return
	}
	s.queueEntry(queued{u: proto.Update{Pts: pts, PtsCount: max(count, 1)}, filler: true, at: time.Now()})
}

func (s *session) queueEntry(q queued) {
	s.umu.Lock()
	if s.closed || s.seen(q.u.Pts) || s.has(q.u.Pts) {
		s.umu.Unlock()
		return
	}
	if s.sync == syncPending && !q.filler {
		// A SYNC_NEEDED is already waiting: the client's getDifference will bring this one too.
		s.syncPts = max(s.syncPts, q.u.Pts)
		s.mark(q.u.Pts, q.u.Pts-q.u.PtsCount)
		s.umu.Unlock()
		return
	}
	i := sort.Search(len(s.queue), func(i int) bool { return s.queue[i].u.Pts > q.u.Pts })
	s.queue = append(s.queue, queued{})
	copy(s.queue[i+1:], s.queue[i:])
	s.queue[i] = q
	over := s.updatesQueued() > maxQueuedUpdates
	s.armAge()
	s.umu.Unlock()
	if over {
		metrics.CSOutboxFull.Add(1)
		slog.Warn("session update queue full; cutting a client that reads too slowly", "user", s.user, "device", s.device)
		s.close()
		return
	}
	s.wake()
}

// seen reports whether the device already has the update ending at pts. The caller holds umu.
func (s *session) seen(pts int64) bool {
	if pts <= s.base {
		return true
	}
	_, ok := s.above[pts]
	return ok
}

// mark records that the device has the range (start, end]. The caller holds umu.
func (s *session) mark(end, start int64) {
	if end <= s.base {
		return
	}
	s.above[end] = start
	s.top = max(s.top, end)
	if s.top-s.base > seenWindow {
		s.base = s.top - seenWindow
	}
	for moved := true; moved; {
		moved = false
		for e, st := range s.above {
			if st <= s.base || e <= s.base {
				s.base = max(s.base, e)
				delete(s.above, e)
				moved = true
			}
		}
	}
}

// has reports whether an entry for pts is queued. The caller holds umu.
func (s *session) has(pts int64) bool {
	i := sort.Search(len(s.queue), func(i int) bool { return s.queue[i].u.Pts >= pts })
	return i < len(s.queue) && s.queue[i].u.Pts == pts
}

// updatesQueued counts queued real updates (not fillers). The caller holds umu.
func (s *session) updatesQueued() int {
	n := 0
	for _, q := range s.queue {
		if !q.filler {
			n++
		}
	}
	return n
}

// agesOldestFirst returns when each queued real update (not a filler) was queued, oldest first.
// The caller holds umu.
func (s *session) agesOldestFirst() []time.Time {
	var ats []time.Time
	for _, q := range s.queue {
		if !q.filler {
			ats = append(ats, q.at)
		}
	}
	slices.SortFunc(ats, func(a, b time.Time) int { return a.Compare(b) })
	return ats
}

// armAge starts the SYNC_NEEDED age check for the moment the syncNeededBacklog-th oldest queued
// update will have been unwritten for syncNeededAfter: only then can 20 updates EACH be over a
// second old (spec §10 F5). The caller holds umu.
func (s *session) armAge() {
	if s.closed || s.sync != syncIdle || s.ageTimer != nil {
		return
	}
	ats := s.agesOldestFirst()
	if len(ats) < syncNeededBacklog {
		return
	}
	due := ats[syncNeededBacklog-1].Add(syncNeededAfter + time.Millisecond)
	s.ageTimer = time.AfterFunc(max(0, time.Until(due)), s.checkAge)
}

// checkAge drops the queued updates for a SYNC_NEEDED when 20 or more of them have each stayed
// unwritten for over a second (spec §10 F5): the writer is stuck on the socket by then, so this
// runs on a timer, never on the writer. Younger updates alone never trigger it, however many.
func (s *session) checkAge() {
	s.umu.Lock()
	s.ageTimer = nil
	if s.closed || s.sync != syncIdle {
		s.umu.Unlock()
		return
	}
	old := 0
	for _, at := range s.agesOldestFirst() {
		if time.Since(at) > syncNeededAfter {
			old++
		}
	}
	if old < syncNeededBacklog {
		s.armAge()
		s.umu.Unlock()
		return
	}
	dropped := 0
	for _, q := range s.queue {
		if !q.filler {
			dropped++
		}
		s.syncPts = max(s.syncPts, q.u.Pts)
	}
	s.base, s.top = max(s.base, s.syncPts), max(s.top, s.syncPts)
	clear(s.above)
	s.queue = nil
	s.sync = syncPending
	pts := s.syncPts
	s.umu.Unlock()
	metrics.CSSyncNeeded.Add(1)
	slog.Warn("socket stalled; dropping pushes for SYNC_NEEDED", "user", s.user, "device", s.device, "dropped", dropped, "pts", pts)
	s.wake()
}

// wake nudges the writer without blocking: one pending kick is enough, it takes everything.
func (s *session) wake() {
	select {
	case s.kick <- struct{}{}:
	default:
	}
}

// take returns what the writer should send now: a SYNC_NEEDED pts (0 for none) and the updates
// ready to go, in pts order. An update is ready when nothing before it is missing, or when the
// oldest held one has waited reorderHold: then everything queued goes, and the client's own gap
// handling (getDifference) covers what never came.
func (s *session) take(now time.Time) (syncPts int64, out []proto.Update) {
	s.umu.Lock()
	defer s.umu.Unlock()
	if s.sync == syncPending {
		syncPts, s.syncPts, s.sync = s.syncPts, 0, syncSent
	}
	// Ready: an update that continues what the device has (its range starts at or below top), or
	// a late one below top (a hole already flushed past: it goes at once, the client sorts it).
	n := 0
	for n < len(s.queue) {
		u := s.queue[n].u
		if u.Pts-u.PtsCount > s.top {
			break
		}
		s.mark(u.Pts, u.Pts-u.PtsCount)
		n++
	}
	if n < len(s.queue) {
		held := s.queue[n].at
		for _, q := range s.queue[n:] {
			if q.at.Before(held) {
				held = q.at
			}
		}
		if wait := held.Add(reorderHold).Sub(now); wait <= 0 {
			for _, q := range s.queue[n:] {
				s.mark(q.u.Pts, q.u.Pts-q.u.PtsCount)
			}
			n = len(s.queue)
		} else if s.holdTimer == nil && !s.closed {
			s.holdTimer = time.AfterFunc(wait, func() {
				s.umu.Lock()
				s.holdTimer = nil
				s.umu.Unlock()
				s.wake()
			})
		}
	}
	for _, q := range s.queue[:n] {
		if !q.filler {
			out = append(out, q.u)
		}
	}
	s.queue = append(s.queue[:0:0], s.queue[n:]...)
	return syncPts, out
}

// settle ends a SYNC_NEEDED cycle once the backlog has drained below syncNeededBacklog, and
// re-arms the age check for what is still queued.
func (s *session) settle() {
	s.umu.Lock()
	if s.sync == syncSent && s.updatesQueued() < syncNeededBacklog {
		s.sync = syncIdle
	}
	s.armAge()
	s.umu.Unlock()
}

// writeLoop is the only goroutine that writes to the socket. A write that takes longer than
// writeTimeout means the peer's receive window is full; treat it like a dead client.
//
// Control frames come first: whatever is in out is written before the update queue is looked at.
// That keeps HELLO_OK (queued before the writer starts) ahead of any push, and an ACK ahead of a
// batch that queued at the same moment.
func (s *session) writeLoop() {
	for {
		select {
		case f := <-s.out:
			if !s.writeOut(f) {
				return
			}
			continue
		default:
		}
		select {
		case f := <-s.out:
			if !s.writeOut(f) {
				return
			}
		case <-s.kick:
			// A kick and a control frame can be ready together (enqueueAck queues the ACK, then
			// its fill kicks): select picks either, so drain the control frames first.
			if !s.drainOut() || !s.flushUpdates() {
				return
			}
		case <-s.done:
			return
		}
	}
}

// drainOut writes every control frame already queued; false means the socket is closed.
func (s *session) drainOut() bool {
	for {
		select {
		case f := <-s.out:
			if !s.writeOut(f) {
				return false
			}
		default:
			return true
		}
	}
}

// writeOut writes one control frame; false means the socket is closed (or closes after it).
//
// A REACT_SIGNAL is stamped with written_ms here, the last moment before the frame is encoded and written:
// control frames wait in out as Go values and are only marshalled by write, so the stamp is a field set
// on the value, not a second encoding. The frame was queued as a copy, so its enqueued_ms stays.
func (s *session) writeOut(f outFrame) bool {
	if sig, ok := f.v.(proto.ReactSignalMsg); ok && f.typ == proto.ReactSignal {
		sig.WrittenMs = time.Now().UnixMilli()
		f.v = sig
	}
	if !s.write(f.typ, f.v) {
		return false
	}
	if f.last {
		s.close()
		return false
	}
	return true
}

// flushUpdates writes a pending SYNC_NEEDED and the ready updates as MSG_BATCH frames: every
// update queued since the last write goes in one frame (spec §6.1), split only to stay under
// MaxFrame. Queued control frames go out first (see the drainOut below).
func (s *session) flushUpdates() bool {
	if s.beforeTake != nil {
		s.beforeTake()
	}
	syncPts, batch := s.take(time.Now())
	// take may have released a push held behind an ACK's pts. enqueueAck queues the ACK in out
	// before it calls own, so by now that ACK is in out: write it first. Without this, a writer
	// already past its select when the ACK arrived would write the batch ahead of it.
	if !s.drainOut() {
		return false
	}
	if syncPts > 0 && !s.write(proto.SyncNeeded, proto.SyncNeededMsg{Pts: syncPts}) {
		return false
	}
	if len(batch) > 0 && !s.writeBatch(batch) {
		return false
	}
	s.settle()
	return true
}

// writeBatch writes updates as one MSG_BATCH, or as several when one frame would pass MaxFrame.
func (s *session) writeBatch(us []proto.Update) bool {
	body, err := json.Marshal(proto.MsgBatchMsg{Updates: us})
	if err != nil {
		slog.Error("encode MSG_BATCH", "err", err)
		s.close()
		return false
	}
	if len(body)+1 > proto.MaxFrame && len(us) > 1 {
		return s.writeBatch(us[:len(us)/2]) && s.writeBatch(us[len(us)/2:])
	}
	return s.write(proto.MsgBatch, json.RawMessage(body))
}

// write writes one frame; false means the socket is closed.
func (s *session) write(typ proto.Type, v any) bool {
	s.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
	if err := proto.WriteFrame(s.conn, typ, v); err != nil {
		// A frame over MaxFrame is a server bug (the SYNC lockout of audit S1 looked exactly like
		// this), not a slow client: say so instead of closing silently.
		if errors.Is(err, proto.ErrBadFrame) {
			slog.Error("frame too large for the wire; closing the socket", "type", typ, "user", s.user, "device", s.device)
		}
		s.close()
		return false
	}
	return true
}

// close is idempotent: reader, writer, a replacing session and shutdown may all call it.
// Closing the conn also unblocks the reader goroutine stuck in ReadFrame.
func (s *session) close() {
	s.once.Do(func() {
		close(s.done)
		s.cancel()
		if s.expiry != nil {
			s.expiry.Stop()
		}
		s.umu.Lock()
		s.closed = true
		for _, t := range []*time.Timer{s.holdTimer, s.ageTimer} {
			if t != nil {
				t.Stop()
			}
		}
		s.queue = nil
		s.umu.Unlock()
		s.cursors.Clear()
		s.stopSignals()
		s.conn.Close()
	})
}
