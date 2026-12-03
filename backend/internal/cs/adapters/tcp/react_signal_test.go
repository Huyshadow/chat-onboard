package tcp

import (
	"encoding/json"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/observability/metrics"
)

func testSession() *session {
	return &session{out: make(chan outFrame, 32), done: make(chan struct{})}
}

func sig(conv int64, items ...proto.ReactSignalItem) proto.ReactSignalMsg {
	return proto.ReactSignalMsg{Type: proto.ReactSignalType, Conv: conv, Msgs: items}
}

// frames drains what the session has queued so far.
func frames(s *session) []proto.ReactSignalMsg {
	var out []proto.ReactSignalMsg
	for {
		select {
		case f := <-s.out:
			if f.typ != proto.ReactSignal {
				panic("not a REACT_SIGNAL: " + f.typ.String())
			}
			out = append(out, f.v.(proto.ReactSignalMsg))
		default:
			return out
		}
	}
}

// TestSignalSmallChatEveryCommit: at most 20 members, every signal goes out at once, none merged.
func TestSignalSmallChatEveryCommit(t *testing.T) {
	th := newSignalThrottle(500*time.Millisecond, 20, time.Now)
	s := testSession()
	for seq := int64(1); seq <= 3; seq++ {
		th.offer(s, sig(7, proto.ReactSignalItem{Msg: 1, Seq: seq, By: "u1"}), 5)
		time.Sleep(30 * time.Millisecond)
	}
	if got := frames(s); len(got) != 3 || got[2].Msgs[0].Seq != 3 {
		t.Fatalf("frames = %+v, want 3 frames", got)
	}
}

// TestSignalBigGroupThrottled: 21 members. The first signal leaves at once; the next two inside the
// window are merged (newest seq per message, the long press kept) into ONE frame at the window's end.
// Times are the diagram's 0 / 100 / 200 / 500 ms scaled by 1/5.
func TestSignalBigGroupThrottled(t *testing.T) {
	th := newSignalThrottle(100*time.Millisecond, 20, time.Now)
	s := testSession()
	th.offer(s, sig(7, proto.ReactSignalItem{Msg: 1, Seq: 15, By: "u3"}), 21)
	if got := frames(s); len(got) != 1 || len(got[0].Msgs) != 1 || got[0].Msgs[0] != (proto.ReactSignalItem{Msg: 1, Seq: 15, By: "u3"}) {
		t.Fatalf("t=0 frames = %+v, want [m1/15] at once", got)
	}
	time.Sleep(20 * time.Millisecond)
	th.offer(s, sig(7, proto.ReactSignalItem{Msg: 1, Seq: 16, By: "u7", Effect: "big"}), 21)
	time.Sleep(20 * time.Millisecond)
	th.offer(s, sig(7, proto.ReactSignalItem{Msg: 5, Seq: 4, By: "u2"}), 21)
	if got := frames(s); len(got) != 0 {
		t.Fatalf("inside the window frames = %+v, want none yet", got)
	}
	time.Sleep(120 * time.Millisecond)
	got := frames(s)
	want := []proto.ReactSignalItem{{Msg: 1, Seq: 16, By: "u7", Effect: "big"}, {Msg: 5, Seq: 4, By: "u2"}}
	if len(got) != 1 || got[0].Conv != 7 || got[0].Type != proto.ReactSignalType || len(got[0].Msgs) != 2 || got[0].Msgs[0] != want[0] || got[0].Msgs[1] != want[1] {
		t.Fatalf("frames = %+v, want one frame %+v", got, want)
	}
	// Quiet for a window: the next one goes out at once again.
	time.Sleep(120 * time.Millisecond)
	th.offer(s, sig(7, proto.ReactSignalItem{Msg: 1, Seq: 17, By: "u1"}), 21)
	if got := frames(s); len(got) != 1 {
		t.Fatalf("after a quiet window frames = %+v, want an immediate frame", got)
	}
}

// TestSignalMergeKeepsLongPressAndNewestSeq: a later click does not erase the effect; a stale seq
// does not overwrite a newer one.
func TestSignalMergeKeepsLongPressAndNewestSeq(t *testing.T) {
	p := mergeSignals(nil, []proto.ReactSignalItem{{Msg: 1, Seq: 5, By: "a", Effect: "big"}})
	p = mergeSignals(p, []proto.ReactSignalItem{{Msg: 1, Seq: 6, By: "b"}, {Msg: 1, Seq: 4, By: "c"}})
	if len(p) != 1 || p[0] != (proto.ReactSignalItem{Msg: 1, Seq: 6, By: "b", Effect: "big"}) {
		t.Fatalf("merged = %+v", p)
	}
}

// TestSignalThrottlePerSocketAndConv: big groups are paced per (conv, socket): another socket and
// another conversation each get their own first signal at once.
func TestSignalThrottlePerSocketAndConv(t *testing.T) {
	th := newSignalThrottle(time.Second, 20, time.Now)
	a, b := testSession(), testSession()
	th.offer(a, sig(7, proto.ReactSignalItem{Msg: 1, Seq: 1}), 30)
	th.offer(b, sig(7, proto.ReactSignalItem{Msg: 1, Seq: 1}), 30)
	th.offer(a, sig(8, proto.ReactSignalItem{Msg: 1, Seq: 1}), 30)
	if len(frames(a)) != 2 || len(frames(b)) != 1 {
		t.Fatal("each (conv, socket) gets its first signal at once")
	}
	a.stopSignals()
}

// TestSignalFullOutboxDropsNotCuts: a signal for a socket whose outbox is full is dropped; the
// session is not cut (a pull catches the change up).
func TestSignalFullOutboxDropsNotCuts(t *testing.T) {
	th := newSignalThrottle(time.Second, 20, time.Now)
	s := &session{out: make(chan outFrame, 1), done: make(chan struct{})}
	s.out <- outFrame{typ: proto.Pong}
	th.offer(s, sig(7, proto.ReactSignalItem{Msg: 1, Seq: 1}), 3)
	select {
	case <-s.done:
		t.Fatal("the session was cut for a dropped signal")
	default:
	}
}

// TestMergeKeepsNewestCommit: a merged item keeps the newest seq AND that seq's commit_ms, never the
// older one's, and the merge is counted (react_signals_merged). A stale seq folded in changes neither.
func TestMergeKeepsNewestCommit(t *testing.T) {
	before := metrics.ReactSignalsMerged.Value()
	p := mergeSignals(nil, []proto.ReactSignalItem{{Msg: 3, Seq: 4, By: "a", CommitMs: 100}})
	p = mergeSignals(p, []proto.ReactSignalItem{{Msg: 3, Seq: 5, By: "b", CommitMs: 200}})
	if len(p) != 1 || p[0].Seq != 5 || p[0].CommitMs != 200 {
		t.Fatalf("merged = %+v, want one item at seq 5 with commit_ms 200", p)
	}
	if got := metrics.ReactSignalsMerged.Value() - before; got != 1 {
		t.Fatalf("react_signals_merged grew by %d, want 1", got)
	}
	p = mergeSignals(p, []proto.ReactSignalItem{{Msg: 3, Seq: 4, By: "a", CommitMs: 100}}) // stale: ignored
	if p[0].Seq != 5 || p[0].CommitMs != 200 {
		t.Fatalf("a stale seq replaced the newer: %+v", p)
	}
}

// TestDroppedSignalCounted: a signal for a socket whose outbox is full is dropped and counted
// (react_signals_dropped); one that is queued is counted as sent.
func TestDroppedSignalCounted(t *testing.T) {
	th := newSignalThrottle(time.Second, 20, time.Now)
	dropped, sent := metrics.ReactSignalsDropped.Value(), metrics.ReactSignalsSent.Value()
	s := &session{out: make(chan outFrame, 1), done: make(chan struct{})}
	th.offer(s, sig(7, proto.ReactSignalItem{Msg: 1, Seq: 1}), 3) // queued
	th.offer(s, sig(7, proto.ReactSignalItem{Msg: 1, Seq: 2}), 3) // outbox full
	if got := metrics.ReactSignalsDropped.Value() - dropped; got != 1 {
		t.Fatalf("react_signals_dropped grew by %d, want 1", got)
	}
	if got := metrics.ReactSignalsSent.Value() - sent; got != 1 {
		t.Fatalf("react_signals_sent grew by %d, want 1", got)
	}
}

func TestSignalThrottleLogsCoalescedSignals(t *testing.T) {
	buf := captureLogs(t)
	now := time.Unix(100, 0)
	th := newSignalThrottle(time.Hour, 20, func() time.Time { return now })
	s := testSession()
	defer s.stopSignals()
	th.offer(s, sig(7, proto.ReactSignalItem{Msg: 1, Seq: 1}), 21)
	frames(s)
	th.offer(s, sig(7, proto.ReactSignalItem{Msg: 1, Seq: 3}, proto.ReactSignalItem{Msg: 2, Seq: 2}), 21)
	th.offer(s, sig(7, proto.ReactSignalItem{Msg: 1, Seq: 2}, proto.ReactSignalItem{Msg: 2, Seq: 4}), 21)

	s.sigMu.Lock()
	s.sigs[7].timer.Stop()
	s.sigMu.Unlock()
	th.flush(s, 7)
	got := frames(s)
	if len(got) != 1 || len(got[0].Msgs) != 2 || got[0].Msgs[0].Seq != 3 || got[0].Msgs[1].Seq != 4 {
		t.Fatalf("flushed %+v, want one signal with seqs 3 and 4", got)
	}
	if lines := strings.Count(buf.String(), `"msg":"react.signal_coalesced"`); lines != 1 {
		t.Fatalf("coalesced log lines = %d, want 1", lines)
	}
}

// TestSignalStampsEnqueuedAndWritten (react observability): a REACT_SIGNAL leaves with enqueued_ms (the CS clock
// when it was queued) and written_ms (read just before the writer wrote it). The frame waits in the outbox
// (no writer yet), so the two differ by about that wait, which is the number a slow socket adds. Both are
// additive: the items and every other field are untouched.
func TestSignalStampsEnqueuedAndWritten(t *testing.T) {
	conn, peer := net.Pipe()
	defer peer.Close()
	s := newSession(conn, "bob", "pc", proto.ProtocolVersion, 0)
	defer s.close()
	before := time.Now().UnixMilli()
	sendSignal(s, sig(7, proto.ReactSignalItem{Msg: 1, Seq: 2, By: "alice", CommitMs: 5}))
	time.Sleep(40 * time.Millisecond) // the frame waits in the outbox: nobody is writing yet
	go s.writeLoop()
	peer.SetReadDeadline(time.Now().Add(3 * time.Second))
	typ, body, err := proto.ReadFrame(peer)
	after := time.Now().UnixMilli()
	if err != nil || typ != proto.ReactSignal {
		t.Fatalf("read = %v, %v, want a REACT_SIGNAL", typ, err)
	}
	var got proto.ReactSignalMsg
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatal(err)
	}
	if got.EnqueuedMs < before || got.WrittenMs > after || got.WrittenMs-got.EnqueuedMs < 35 {
		t.Fatalf("enqueued_ms/written_ms = %d/%d in [%d, %d], want the writer's stamp >= 35 ms after the queue's", got.EnqueuedMs, got.WrittenMs, before, after)
	}
	if want := (proto.ReactSignalItem{Msg: 1, Seq: 2, By: "alice", CommitMs: 5}); got.Conv != 7 || len(got.Msgs) != 1 || got.Msgs[0] != want {
		t.Fatalf("signal = %+v, want conv 7 and the item %+v unchanged", got, want)
	}
}
