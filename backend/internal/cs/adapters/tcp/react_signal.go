package tcp

import (
	"log/slog"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/observability/metrics"
)

// Signal throttle defaults: a chat of more than signalBigGroup members gets its
// REACT_SIGNALs at most once per signalWindow per socket.
const (
	signalBigGroup = 20
	signalWindow   = 500 * time.Millisecond
)

// signalState is one (conversation, socket) pair of a big group: when the last signal left, and what
// has come in since, merged.
type signalState struct {
	lastSent time.Time
	pending  []proto.ReactSignalItem // first-appearance order, one per message
	queued   int                     // number of incoming signals folded into pending
	timer    *time.Timer
}

// signalThrottle decides when a REACT_SIGNAL reaches a socket. It lives on the connection server,
// per (conv, socket), because the CS already holds the receiver's socket: no cross-core state.
//
//   - A chat of at most bigGroup members: every signal goes out at once.
//   - A bigger one: the first goes at once, then at most one frame per window covering everything
//     since the last. A merged frame keeps the highest seq per message and the last effect per message.
//
// A signal is best-effort: if the socket's outbox is full the frame is dropped, never cutting the
// client for it (the next pull catches the change up).
type signalThrottle struct {
	window   time.Duration
	bigGroup int
	now      func() time.Time
}

func newSignalThrottle(window time.Duration, bigGroup int, now func() time.Time) *signalThrottle {
	return &signalThrottle{window: window, bigGroup: bigGroup, now: now}
}

// offer hands one signal for sess; members is the conversation's active member count.
func (t *signalThrottle) offer(sess *session, sig proto.ReactSignalMsg, members int) {
	if members <= t.bigGroup {
		sendSignal(sess, sig)
		return
	}
	sess.sigMu.Lock()
	defer sess.sigMu.Unlock()
	if sess.sigs == nil {
		sess.sigs = map[int64]*signalState{}
	}
	st := sess.sigs[sig.Conv]
	if st == nil {
		st = &signalState{}
		sess.sigs[sig.Conv] = st
	}
	now := t.now()
	if st.timer == nil && (st.lastSent.IsZero() || now.Sub(st.lastSent) >= t.window) {
		st.lastSent = now
		sendSignal(sess, sig)
		return
	}
	st.pending = mergeSignals(st.pending, sig.Msgs)
	st.queued++
	if st.timer != nil {
		return
	}
	conv := sig.Conv
	st.timer = time.AfterFunc(max(st.lastSent.Add(t.window).Sub(now), time.Millisecond), func() { t.flush(sess, conv) })
}

// flush sends what was merged since the last frame.
func (t *signalThrottle) flush(sess *session, conv int64) {
	sess.sigMu.Lock()
	defer sess.sigMu.Unlock()
	st := sess.sigs[conv]
	if st == nil {
		return
	}
	st.timer = nil
	queued := st.queued
	st.queued = 0
	if len(st.pending) == 0 {
		return
	}
	msgs := st.pending
	if queued > 1 {
		slog.Debug("react.signal_coalesced", "conv", conv, "signals", queued, "msgs", len(msgs))
	}
	st.pending, st.lastSent = nil, t.now()
	sendSignal(sess, proto.ReactSignalMsg{Type: proto.ReactSignalType, Conv: conv, Msgs: msgs})
}

// sendSignal queues one REACT_SIGNAL best-effort and counts it: sent when queued, dropped when the
// socket's outbox is full (react_signals_sent / react_signals_dropped). The frame leaves with enqueued_ms
// (the CS clock now); the writer adds written_ms (see session.writeOut).
func sendSignal(sess *session, sig proto.ReactSignalMsg) {
	sig.EnqueuedMs = time.Now().UnixMilli()
	if sess.enqueueDroppable(proto.ReactSignal, sig) {
		metrics.ReactSignalsSent.Add(1)
	} else {
		metrics.ReactSignalsDropped.Add(1)
	}
}

// stopSignals drops a closed socket's pending signals and timers.
func (s *session) stopSignals() {
	s.sigMu.Lock()
	defer s.sigMu.Unlock()
	for _, st := range s.sigs {
		if st.timer != nil {
			st.timer.Stop()
		}
	}
	s.sigs = nil
}

// mergeSignals folds incoming items into pending: one item per message, the highest seq wins (with that seq's
// commit_ms: the item is replaced whole, so the commit time is never an older seq's), and a long press
// (effect) is kept when a later click on the same message carries none. Every item folded into an
// existing one counts in react_signals_merged.
func mergeSignals(pending, in []proto.ReactSignalItem) []proto.ReactSignalItem {
	for _, it := range in {
		i := indexOfMsg(pending, it.Msg)
		switch {
		case i < 0:
			pending = append(pending, it)
		case it.Seq >= pending[i].Seq:
			metrics.ReactSignalsMerged.Add(1)
			if it.Effect == "" {
				it.Effect = pending[i].Effect
			}
			pending[i] = it
		default:
			metrics.ReactSignalsMerged.Add(1) // a stale seq folded away
		}
	}
	return pending
}

func indexOfMsg(items []proto.ReactSignalItem, msg int64) int {
	for i := range items {
		if items[i].Msg == msg {
			return i
		}
	}
	return -1
}
