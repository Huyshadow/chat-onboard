package tcp

import (
	"encoding/json"
	"net"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// pipeSession is a session on one end of an in-memory pipe; the test reads the other end. A write
// on a net.Pipe blocks until the other end reads it, which is how these tests stall the writer.
func pipeSession(t *testing.T, pts int64) (*session, net.Conn) {
	t.Helper()
	server, client := net.Pipe()
	t.Cleanup(func() { client.Close() })
	sess := newSession(server, "bob", "pc", proto.ProtocolVersion, pts)
	t.Cleanup(sess.close)
	return sess, client
}

// upd is a one-pts message update in conv 1.
func upd(pts int64) proto.Update {
	return proto.Update{Pts: pts, PtsCount: 1, Kind: proto.UpdateMessage, ConvID: 1, ServerID: pts,
		Message: &proto.Message{ConvID: 1, ServerID: pts, Body: "m"}}
}

// readFrame reads one frame within wait; ok is false when none came.
func readFrame(t *testing.T, c net.Conn, wait time.Duration) (proto.Type, []byte, bool) {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(wait))
	typ, body, err := proto.ReadFrame(c)
	if err != nil {
		return 0, nil, false
	}
	return typ, body, true
}

// batchPts reads the next frame, which must be a MSG_BATCH, and returns its updates' pts.
func batchPts(t *testing.T, c net.Conn, wait time.Duration) []int64 {
	t.Helper()
	typ, body, ok := readFrame(t, c, wait)
	if !ok {
		t.Fatalf("no MSG_BATCH within %s", wait)
	}
	if typ != proto.MsgBatch {
		t.Fatalf("got %v %s, want MSG_BATCH", typ, body)
	}
	var b proto.MsgBatchMsg
	if err := json.Unmarshal(body, &b); err != nil {
		t.Fatal(err)
	}
	out := make([]int64, len(b.Updates))
	for i, u := range b.Updates {
		out[i] = u.Pts
	}
	return out
}

func equalPts(a, b []int64) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// TestSessionCoalescesBatch (spec §6.1 "PUSH MSG_BATCH in pts order"): three pushes queued before
// the writer runs, in the wrong order, leave as ONE MSG_BATCH holding all three in pts order.
func TestSessionCoalescesBatch(t *testing.T) {
	sess, c := pipeSession(t, 0)
	sess.push(upd(2))
	sess.push(upd(3))
	sess.push(upd(1))
	go sess.writeLoop()
	if got := batchPts(t, c, time.Second); !equalPts(got, []int64{1, 2, 3}) {
		t.Fatalf("MSG_BATCH pts = %v, want one frame [1 2 3]", got)
	}
	if typ, body, ok := readFrame(t, c, 300*time.Millisecond); ok {
		t.Fatalf("unexpected second frame %v %s", typ, body)
	}
}

// TestSessionReorderHolds (spec §10 F1, G8): an update past a missing pts is held up to 200 ms for
// the missing one; once it arrives both go out together, in order. A gap that never fills is
// flushed after the hold. The missing update arriving late (the outbox sweeper redelivering a dead
// core's fan-out) still goes out, once: dedupe is by the pts actually written, so a second copy of
// any of them is dropped. My own ACK fills the hole its message leaves in my log (the sender's
// device gets no push of its own send).
func TestSessionReorderHolds(t *testing.T) {
	sess, c := pipeSession(t, 10)
	go sess.writeLoop()

	sess.push(upd(12))
	if typ, body, ok := readFrame(t, c, 100*time.Millisecond); ok {
		t.Fatalf("pts 12 went out before the missing 11: %v %s", typ, body)
	}
	sess.push(upd(11))
	if got := batchPts(t, c, time.Second); !equalPts(got, []int64{11, 12}) {
		t.Fatalf("after 11 arrived: %v, want [11 12]", got)
	}

	start := time.Now()
	sess.push(upd(14)) // 13 is late
	if got := batchPts(t, c, time.Second); !equalPts(got, []int64{14}) {
		t.Fatalf("held gap flush: %v, want [14]", got)
	}
	if held := time.Since(start); held < 150*time.Millisecond {
		t.Fatalf("pts 14 went out after %s, want it held ~200ms for 13", held)
	}
	sess.push(upd(13)) // late, never written: it goes, at once
	if got := batchPts(t, c, 150*time.Millisecond); !equalPts(got, []int64{13}) {
		t.Fatalf("late 13: %v, want [13] at once", got)
	}
	sess.push(upd(13)) // redeliveries of written pts
	sess.push(upd(14))
	sess.push(upd(11))
	if typ, body, ok := readFrame(t, c, 300*time.Millisecond); ok {
		t.Fatalf("duplicate update written: %v %s", typ, body)
	}

	sess.own(15, 1) // my ACK for pts 15
	sess.push(upd(16))
	if got := batchPts(t, c, 150*time.Millisecond); !equalPts(got, []int64{16}) {
		t.Fatalf("after my own ACK at 15: %v, want [16] at once", got)
	}
}

// TestSessionSyncNeededAt20 (spec §10 F5, D5): the writer is stuck on one frame (the client stopped
// reading). Twenty more updates stay unwritten for over a second, so they are dropped and ONE
// SYNC_NEEDED replaces them. An ACK queued meanwhile is never dropped. While that SYNC_NEEDED is
// still waiting for the socket, later updates are dropped into it too (its pts is the highest
// dropped) instead of starting a second one; once the socket drains, pushes are MSG_BATCH again.
func TestSessionSyncNeededAt20(t *testing.T) {
	sess, c := pipeSession(t, 0)
	go sess.writeLoop()

	sess.push(upd(1)) // the writer blocks on this frame: nobody reads c yet
	time.Sleep(50 * time.Millisecond)
	for p := int64(2); p <= 21; p++ {
		sess.push(upd(p))
	}
	sess.enqueue(proto.AckBatch, proto.AckBatchMsg{ConvID: 1, Items: []proto.AckItem{{ClientMsgID: "c-1", Status: proto.AckOK, Pts: 99, PtsCount: 1}}})
	time.Sleep(1300 * time.Millisecond) // > 1 s unwritten: 2..21 are dropped
	for p := int64(22); p <= 45; p++ {  // 24 more while still stuck: no second SYNC_NEEDED
		sess.push(upd(p))
	}
	time.Sleep(1200 * time.Millisecond)

	var syncs []int64
	var got []int64
	acks := 0
	for {
		typ, body, ok := readFrame(t, c, 400*time.Millisecond)
		if !ok {
			break
		}
		switch typ {
		case proto.SyncNeeded:
			var s proto.SyncNeededMsg
			json.Unmarshal(body, &s)
			syncs = append(syncs, s.Pts)
		case proto.MsgBatch:
			var b proto.MsgBatchMsg
			json.Unmarshal(body, &b)
			for _, u := range b.Updates {
				got = append(got, u.Pts)
			}
		case proto.AckBatch:
			acks++
		default:
			t.Fatalf("unexpected %v %s", typ, body)
		}
	}
	if len(syncs) != 1 || syncs[0] != 45 {
		t.Fatalf("SYNC_NEEDED frames = %v, want exactly one with pts 45 (the highest dropped)", syncs)
	}
	if acks != 1 {
		t.Fatalf("ACK frames = %d, want 1 (an ACK is never dropped)", acks)
	}
	if !equalPts(got, []int64{1}) {
		t.Fatalf("written updates = %v, want only 1 (2..45 dropped for the SYNC_NEEDED)", got)
	}

	// Drained: the session is back to normal and a new update is plain MSG_BATCH again.
	sess.push(upd(46))
	if p := batchPts(t, c, time.Second); !equalPts(p, []int64{46}) {
		t.Fatalf("after the drain: %v, want [46]", p)
	}
}

// TestSessionNoSyncNeededWhenWriterKeepsUp: 50 updates pushed at once to a reader that keeps up
// are written, never replaced by SYNC_NEEDED (the queue length alone is not the trigger, F5).
func TestSessionNoSyncNeededWhenWriterKeepsUp(t *testing.T) {
	sess, c := pipeSession(t, 0)
	go sess.writeLoop()
	for p := int64(1); p <= 50; p++ {
		sess.push(upd(p))
	}
	var got []int64
	for len(got) < 50 {
		typ, body, ok := readFrame(t, c, 2*time.Second)
		if !ok {
			t.Fatalf("got %d of 50 updates", len(got))
		}
		if typ != proto.MsgBatch {
			t.Fatalf("got %v %s, want MSG_BATCH", typ, body)
		}
		var b proto.MsgBatchMsg
		json.Unmarshal(body, &b)
		for _, u := range b.Updates {
			got = append(got, u.Pts)
		}
	}
	for i, p := range got {
		if p != int64(i+1) {
			t.Fatalf("updates = %v, want 1..50 in order", got)
		}
	}
}

// TestSessionAckBeforeReleasedBatch (fix B): a push at 16 waits for 15; my ACK at 15 releases it.
// The ACK must reach the client before the batch it released, every time.
func TestSessionAckBeforeReleasedBatch(t *testing.T) {
	for i := range 20 {
		sess, c := pipeSession(t, 14)
		go sess.writeLoop()
		sess.push(upd(16))
		time.Sleep(10 * time.Millisecond) // the writer has looked at the queue and is holding 16
		sess.enqueueAckBatch(proto.AckBatchMsg{ConvID: 1, Items: []proto.AckItem{{ClientMsgID: "c-15", Status: proto.AckOK, Pts: 15, PtsCount: 1}}})
		typ, body, ok := readFrame(t, c, time.Second)
		if !ok || typ != proto.AckBatch {
			t.Fatalf("round %d: first frame %v %s, want the ACK_BATCH", i, typ, body)
		}
		if got := batchPts(t, c, time.Second); !equalPts(got, []int64{16}) {
			t.Fatalf("round %d: then %v, want [16]", i, got)
		}
		sess.close()
	}
}

// TestSessionAckBeforeBatchWriterInFlush: the writer is already inside flushUpdates (woken by a
// kick, before take) when the reader runs enqueueAck. take then releases the push held behind the
// ACK's pts, and the ACK, queued in out before own, must still be written before that MSG_BATCH.
func TestSessionAckBeforeBatchWriterInFlush(t *testing.T) {
	for i := range 20 {
		sess, c := pipeSession(t, 14)
		inFlush, release := make(chan struct{}), make(chan struct{})
		var once sync.Once
		sess.beforeTake = func() {
			once.Do(func() {
				close(inFlush)
				<-release
			})
		}
		go sess.writeLoop()
		sess.push(upd(16)) // held behind 15; its kick wakes the writer into flushUpdates
		select {
		case <-inFlush:
		case <-time.After(time.Second):
			t.Fatalf("round %d: the writer never entered flushUpdates", i)
		}
		sess.enqueueAckBatch(proto.AckBatchMsg{ConvID: 1, Items: []proto.AckItem{{ClientMsgID: "c-15", Status: proto.AckOK, Pts: 15, PtsCount: 1}}})
		close(release)
		typ, body, ok := readFrame(t, c, time.Second)
		if !ok || typ != proto.AckBatch {
			t.Fatalf("round %d: first frame %v %s, want the ACK_BATCH", i, typ, body)
		}
		if got := batchPts(t, c, time.Second); !equalPts(got, []int64{16}) {
			t.Fatalf("round %d: then %v, want [16]", i, got)
		}
		sess.close()
	}
}

// TestSessionSyncNeededCountsEachAge (fix C, spec §10 F5): 20 queued updates of which only ONE has
// been unwritten for over a second is not a stall of 20: no SYNC_NEEDED, nothing dropped. Once 20
// of them are each over a second old, it fires.
func TestSessionSyncNeededCountsEachAge(t *testing.T) {
	sess, c := pipeSession(t, 0)
	go sess.writeLoop()
	sess.push(upd(1)) // the writer blocks on this frame
	time.Sleep(50 * time.Millisecond)
	sess.push(upd(2)) // the one old update
	time.Sleep(1100 * time.Millisecond)
	for p := int64(3); p <= 21; p++ { // 19 young ones: 20 queued, 1 old
		sess.push(upd(p))
	}
	time.Sleep(500 * time.Millisecond)
	sess.umu.Lock()
	state, queued := sess.sync, sess.updatesQueued()
	sess.umu.Unlock()
	if state != syncIdle || queued != 20 {
		t.Fatalf("1 old + 19 young: sync state %d with %d queued, want idle with 20 (no SYNC_NEEDED)", state, queued)
	}
	time.Sleep(700 * time.Millisecond) // now all 20 are over a second old
	sess.umu.Lock()
	state = sess.sync
	sess.umu.Unlock()
	if state != syncPending {
		t.Fatalf("20 updates each over 1 s old: sync state %d, want a pending SYNC_NEEDED", state)
	}
	var syncs []int64
	for {
		typ, body, ok := readFrame(t, c, 400*time.Millisecond)
		if !ok {
			break
		}
		if typ == proto.SyncNeeded {
			var s proto.SyncNeededMsg
			json.Unmarshal(body, &s)
			syncs = append(syncs, s.Pts)
		}
	}
	if len(syncs) != 1 || syncs[0] != 21 {
		t.Fatalf("SYNC_NEEDED frames = %v, want one at pts 21", syncs)
	}
}

// TestSessionClosedQueuesNothing (fix D): after close, a push or an ACK fill queues nothing and
// arms no timer.
func TestSessionClosedQueuesNothing(t *testing.T) {
	sess, _ := pipeSession(t, 0)
	sess.close()
	for p := int64(2); p <= 40; p++ {
		sess.push(upd(p))
	}
	sess.own(1, 1)
	sess.umu.Lock()
	defer sess.umu.Unlock()
	if len(sess.queue) != 0 || sess.ageTimer != nil || sess.holdTimer != nil {
		t.Fatalf("after close: %d queued, age timer %v, hold timer %v; want nothing", len(sess.queue), sess.ageTimer != nil, sess.holdTimer != nil)
	}
}

// stuckThenDrain blocks the writer on update 1, pushes 2..21 and queues extra while stuck, waits
// past the SYNC_NEEDED age, then reads everything: the frames by type, and the pts written.
func stuckThenDrain(t *testing.T, extra func(*session)) (map[proto.Type][][]byte, []int64) {
	t.Helper()
	sess, c := pipeSession(t, 0)
	go sess.writeLoop()
	sess.push(upd(1))
	time.Sleep(50 * time.Millisecond)
	for p := int64(2); p <= 21; p++ {
		sess.push(upd(p))
	}
	extra(sess)
	time.Sleep(1300 * time.Millisecond)
	frames := map[proto.Type][][]byte{}
	var got []int64
	for {
		typ, body, ok := readFrame(t, c, 400*time.Millisecond)
		if !ok {
			return frames, got
		}
		frames[typ] = append(frames[typ], body)
		if typ == proto.MsgBatch {
			var b proto.MsgBatchMsg
			json.Unmarshal(body, &b)
			for _, u := range b.Updates {
				got = append(got, u.Pts)
			}
		}
	}
}

// TestReceiptNeverDroppedOnSyncNeeded (v1/3, F5): a RECEIPT queued while the socket is stuck
// survives the drop that turns the queued updates into SYNC_NEEDED.
func TestReceiptNeverDroppedOnSyncNeeded(t *testing.T) {
	rc := proto.ReceiptMsg{ConvID: 1, User: "alice", DeliveredID: 5, ReadID: 4, ReadAt: 1762230000123}
	frames, got := stuckThenDrain(t, func(s *session) { s.enqueue(proto.Receipt, rc) })
	if len(frames[proto.SyncNeeded]) != 1 || !equalPts(got, []int64{1}) {
		t.Fatalf("sync needed %d, written %v: want the updates dropped for one SYNC_NEEDED", len(frames[proto.SyncNeeded]), got)
	}
	var back proto.ReceiptMsg
	if len(frames[proto.Receipt]) != 1 || json.Unmarshal(frames[proto.Receipt][0], &back) != nil || back != rc {
		t.Fatalf("RECEIPT frames = %q, want exactly %+v", frames[proto.Receipt], rc)
	}
}

// TestReadAckNeverDroppedOnSyncNeeded (v1/3, F5): a READ_ACK queued while the socket is stuck is
// written, never dropped with the updates.
func TestReadAckNeverDroppedOnSyncNeeded(t *testing.T) {
	ack := proto.ReadAckMsg{ConvID: 1, UpTo: 62, Pts: 104, PtsCount: 1}
	frames, _ := stuckThenDrain(t, func(s *session) { s.enqueueReadAck(ack) })
	if len(frames[proto.SyncNeeded]) != 1 {
		t.Fatalf("sync needed frames = %d, want 1", len(frames[proto.SyncNeeded]))
	}
	var back proto.ReadAckMsg
	if len(frames[proto.ReadAck]) != 1 || json.Unmarshal(frames[proto.ReadAck][0], &back) != nil || back != ack {
		t.Fatalf("READ_ACK frames = %q, want exactly %+v", frames[proto.ReadAck], ack)
	}
}

// TestReadAckFillsReorderGap (v1/3, Review Focus 2): my READ's pts reaches this device in its
// READ_ACK, not a push, so a push after it is not held waiting for that pts.
func TestReadAckFillsReorderGap(t *testing.T) {
	sess, c := pipeSession(t, 3)
	go sess.writeLoop()
	sess.enqueueReadAck(proto.ReadAckMsg{ConvID: 1, UpTo: 2, Pts: 4, PtsCount: 1})
	if typ, _, ok := readFrame(t, c, time.Second); !ok || typ != proto.ReadAck {
		t.Fatalf("first frame %v %v, want READ_ACK", typ, ok)
	}
	start := time.Now()
	sess.push(upd(5))
	if p := batchPts(t, c, time.Second); !equalPts(p, []int64{5}) || time.Since(start) > 150*time.Millisecond {
		t.Fatalf("pushed %v after %s: pts 5 waited for the READ_ACK's pts 4", p, time.Since(start))
	}
}
