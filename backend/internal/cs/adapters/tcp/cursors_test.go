package tcp

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/cs/adapters/corehttp"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/testenv"
)

// slowCursorCore is a fake core whose /delivered and /read take 800ms (a core waiting on Redis or
// its pool) while /send answers at once. It records every cursor call it gets.
type slowCursorCore struct {
	mu    sync.Mutex
	calls []string
	ups   map[string]int64 // path → highest up_to received
	convs []int64          // the chats of every DELIVERED item received
	items []int            // items per DELIVERED call
}

func startSlowCursorCS(t *testing.T) (string, *slowCursorCore) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	fc := &slowCursorCore{ups: map[string]int64{}}
	mux := http.NewServeMux()
	cursor := func(w http.ResponseWriter, r *http.Request) {
		var rd proto.ReadMsg
		var dl proto.DeliveredMsg
		if r.URL.Path == "/read" {
			json.NewDecoder(r.Body).Decode(&rd)
		} else {
			json.NewDecoder(r.Body).Decode(&dl)
		}
		fc.mu.Lock()
		fc.calls = append(fc.calls, r.URL.Path)
		fc.ups[r.URL.Path] = max(fc.ups[r.URL.Path], rd.UpTo)
		for _, it := range dl.Items {
			fc.ups[r.URL.Path] = max(fc.ups[r.URL.Path], it.UpTo)
			fc.convs = append(fc.convs, it.ConvID)
		}
		fc.items = append(fc.items, len(dl.Items))
		fc.mu.Unlock()
		time.Sleep(800 * time.Millisecond)
		if r.URL.Path == "/read" {
			json.NewEncoder(w).Encode(proto.ReadAckMsg{ConvID: rd.ConvID, UpTo: rd.UpTo, Pts: 104, PtsCount: 1})
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}
	mux.HandleFunc("POST /hello", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(`{"pts":0}`)) })
	mux.HandleFunc("POST /delivered", cursor)
	mux.HandleFunc("POST /read", cursor)
	mux.HandleFunc("POST /send_batch", func(w http.ResponseWriter, r *http.Request) {
		var in proto.SendBatchMsg
		json.NewDecoder(r.Body).Decode(&in)
		json.NewEncoder(w).Encode(proto.AckBatchMsg{ConvID: in.ConvID,
			Items: []proto.AckItem{{ClientMsgID: in.Items[0].ClientMsgID, Status: proto.AckOK, ServerID: 1}}})
	})
	core := httptest.NewServer(mux)
	t.Cleanup(core.Close)
	rdb := testenv.Redis(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := New(Config{Node: "cs-1", Core: corehttp.New(corehttp.Config{Cores: []string{core.URL}}), Presence: csredis.NewPresence(rdb),
		Subscriber: csredis.NewSubscriber(rdb, "cs-1"), MediaURL: "http://media.test"})
	go srv.Serve(ctx, ln)
	return ln.Addr().String(), fc
}

// TestSendIsNotQueuedBehindCursorUpdates (found by `chat sim`, 1000 users): a socket's frames
// were all relayed in order on its reader goroutine, so a SEND waited for every DELIVERED and READ
// the device had sent before it. A busy group member sends a DELIVERED every 300ms, and at peak
// those core calls put the "✓ sent" p99 at 600ms although the core answered SENDs in 5ms.
// DELIVERED and READ have no reply and are max-merged by the core, so they now go through a
// per-socket flusher: the SEND behind them is ACKed at once.
func TestSendIsNotQueuedBehindCursorUpdates(t *testing.T) {
	addr, _ := startSlowCursorCS(t)
	c := dial(t, addr, "alice", "phone")
	c.write(proto.Delivered, proto.DeliveredMsg{Items: []proto.DeliveredItem{{ConvID: 1, UpTo: 5}}})
	c.write(proto.Read, proto.ReadMsg{ConvID: 1, UpTo: 5})
	start := time.Now()
	ack := c.sendOne(1, proto.SendItem{ClientMsgID: "hol-1", Body: "hi"})
	if took := time.Since(start); ack.ClientMsgID != "hol-1" || took > 400*time.Millisecond {
		t.Fatalf("ACK %+v after %s: the SEND waited behind the cursor updates", ack, took)
	}
}

// TestCursorUpdatesCoalesce: while one DELIVERED is in flight, fifty more for the same
// conversation collapse into one call carrying the highest seq. The core max-merges anyway, so
// the forty-nine in between would only be load; and the last value must never be lost.
func TestCursorUpdatesCoalesce(t *testing.T) {
	addr, fc := startSlowCursorCS(t)
	c := dial(t, addr, "alice", "phone")
	for i := int64(1); i <= 50; i++ {
		c.write(proto.Delivered, proto.DeliveredMsg{Items: []proto.DeliveredItem{{ConvID: 1, UpTo: i}}})
	}
	testenv.Eventually(t, 5*time.Second, "the highest DELIVERED to reach the core", func() bool {
		fc.mu.Lock()
		defer fc.mu.Unlock()
		return fc.ups["/delivered"] == 50
	})
	time.Sleep(900 * time.Millisecond)
	fc.mu.Lock()
	defer fc.mu.Unlock()
	if len(fc.calls) > 3 {
		t.Fatalf("%d core calls for 50 DELIVERED of one conversation, want them coalesced", len(fc.calls))
	}
}

// TestDeliveredFrameForManyChatsIsOneCall (v1/3): one DELIVERED frame for 3 chats reaches the core
// as ONE /delivered call with 3 items.
func TestDeliveredFrameForManyChatsIsOneCall(t *testing.T) {
	addr, fc := startSlowCursorCS(t)
	c := dial(t, addr, "alice", "phone")
	c.write(proto.Delivered, proto.DeliveredMsg{Items: []proto.DeliveredItem{{ConvID: 1, UpTo: 4}, {ConvID: 2, UpTo: 9}, {ConvID: 3, UpTo: 1}}})
	testenv.Eventually(t, 3*time.Second, "the DELIVERED to reach the core", func() bool {
		fc.mu.Lock()
		defer fc.mu.Unlock()
		return len(fc.calls) > 0
	})
	fc.mu.Lock()
	defer fc.mu.Unlock()
	if len(fc.calls) != 1 || fc.items[0] != 3 || len(fc.convs) != 3 {
		t.Fatalf("calls %v with items %v (chats %v), want one call with the 3 chats", fc.calls, fc.items, fc.convs)
	}
}

// TestDeliveredOver50RejectedOnSocket (Zalo MAX_CHUNK_WS): a DELIVERED frame with more than 50
// chats is answered bad_request and nothing reaches the core.
func TestDeliveredOver50RejectedOnSocket(t *testing.T) {
	addr, fc := startSlowCursorCS(t)
	c := dial(t, addr, "alice", "phone")
	var m proto.DeliveredMsg
	for i := range int64(proto.MaxDeliveredItems + 1) {
		m.Items = append(m.Items, proto.DeliveredItem{ConvID: i + 1, UpTo: 1})
	}
	c.write(proto.Delivered, m)
	var e proto.ErrorMsg
	c.expect(proto.Error, &e)
	if e.Code != proto.CodeBadRequest {
		t.Fatalf("error = %+v, want bad_request", e)
	}
	time.Sleep(200 * time.Millisecond)
	fc.mu.Lock()
	defer fc.mu.Unlock()
	if len(fc.calls) != 0 {
		t.Fatalf("core calls %v for a refused DELIVERED", fc.calls)
	}
}

// TestReadAnsweredWithReadAck (v1/3, R2): a READ frame is answered by a READ_ACK with the core's
// pts for my read update.
func TestReadAnsweredWithReadAck(t *testing.T) {
	addr, _ := startSlowCursorCS(t)
	c := dial(t, addr, "alice", "phone")
	c.write(proto.Read, proto.ReadMsg{ConvID: 1, UpTo: 62})
	var ack proto.ReadAckMsg
	c.expect(proto.ReadAck, &ack)
	if ack != (proto.ReadAckMsg{ConvID: 1, UpTo: 62, Pts: 104, PtsCount: 1}) {
		t.Fatalf("READ_ACK = %+v", ack)
	}
}
