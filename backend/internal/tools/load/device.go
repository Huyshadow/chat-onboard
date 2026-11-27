package load

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/client/adapters/tcp"
	appclient "github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/auth"
)

// device is one simulated user with one socket, behaving like a well-mannered v6 client: its sends
// wait in typing order, ONE SEND_BATCH (up to 12 of them) is in flight at a time, and the same
// batch (same client_msg_ids, so dedupe makes that safe) goes again after a "retry", after
// "rate_limited" once the wait is over, and after a reconnect.
type device struct {
	r     *runner
	idx   int
	user  string
	conv  int64
	addrs []string // CS addresses, starting with this device's home node

	queue chan *outMsg // sends the scheduler handed over, waiting for the socket

	wmu  sync.Mutex
	conn net.Conn // nil while disconnected

	mu       sync.Mutex
	pending  map[string]*outMsg // client_msg_id → send still waiting for its ACK
	order    []*outMsg          // the same sends in typing order: the next batch is its head
	inflight []*outMsg          // the one batch on the socket, nil if none
	waiting  bool               // a resend of the batch is scheduled
	online   bool               // a socket is attached
	gen      int                // socket generation: a resend timer of an older socket does nothing
	got      map[int64]bool     // seqs of this device's conversation it has received
	media    string             // the core's HTTP base from HELLO_OK: history for the repair check
}

// outMsg is one send. due is when the schedule wanted it sent: every latency is measured from it.
type outMsg struct {
	cmid    string
	step    int
	due     time.Time
	body    string
	retries int // retry / rate_limited answers so far, for the backoff; guarded by device.mu
}

func newDevice(r *runner, i int) *device {
	addrs := make([]string, len(r.cfg.CS))
	for k := range addrs {
		addrs[k] = r.cfg.CS[(i+k)%len(r.cfg.CS)]
	}
	return &device{r: r, idx: i, user: r.userOf(i), conv: r.convOf(i), addrs: addrs,
		queue: make(chan *outMsg, 1024), pending: map[string]*outMsg{}, got: map[int64]bool{}}
}

// enqueue hands a send to the device without ever blocking the scheduler. A full queue means
// this process can't keep up with its own schedule; that is counted as "dropped" and fails the
// step, because the numbers after that point describe the load generator, not the cluster.
func (d *device) enqueue(step int, due time.Time) {
	body := fmt.Sprintf("load %d %d ", step, due.UnixNano())
	body += strings.Repeat("x", max(0, d.r.cfg.BodySize-len(body)))
	m := &outMsg{cmid: uuid.NewString(), step: step, due: due, body: body}
	st := d.r.steps[step]
	select {
	case d.queue <- m:
		st.mu.Lock()
		st.sent++
		st.mu.Unlock()
	default:
		st.mu.Lock()
		st.dropped++
		st.mu.Unlock()
	}
}

// run keeps the device connected until ctx ends: dial, read until the socket dies, dial the
// next CS. connected is called once, with the first dial's result.
func (d *device) run(ctx context.Context, connected func(error)) {
	go d.writer(ctx)
	go d.pinger(ctx)
	first := true
	for n := 0; ctx.Err() == nil; n++ {
		conn, err := d.dial(ctx, d.addrs[n%len(d.addrs)])
		if first {
			connected(err)
			first = false
			if err != nil {
				return
			}
		}
		if err != nil {
			sleep(ctx, 200*time.Millisecond)
			continue
		}
		d.attach(conn)
		d.read(ctx, conn)
		d.wmu.Lock()
		d.conn = nil
		d.wmu.Unlock()
		d.mu.Lock()
		d.online, d.inflight, d.waiting = false, nil, false
		d.gen++
		d.mu.Unlock()
		conn.Close()
		if ctx.Err() == nil {
			d.r.disconnects.Add(1)
			sleep(ctx, 200*time.Millisecond)
		}
	}
	d.wmu.Lock()
	if d.conn != nil {
		d.conn.Close()
	}
	d.wmu.Unlock()
}

// token mints this device a one-hour device token when the cluster requires one (ZL-M7 A9).
func (d *device) token() string {
	if d.r.cfg.AuthSecret == nil {
		return ""
	}
	now := time.Now()
	return auth.Mint(d.r.cfg.AuthSecret, auth.Claims{Sub: d.user, Dev: "load", Iss: auth.Issuer, Aud: auth.Audience,
		Iat: now.Unix(), Exp: now.Add(time.Hour).Unix()})
}

// dial connects and does the HELLO handshake; the device is usable once HELLO_OK is back.
func (d *device) dial(ctx context.Context, addr string) (net.Conn, error) {
	dl := net.Dialer{Timeout: 5 * time.Second}
	conn, err := dl.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, err
	}
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	if err := proto.WriteFrame(conn, proto.Hello, proto.HelloMsg{V: proto.ProtocolVersion, User: d.user, Device: "load", Token: d.token()}); err != nil {
		conn.Close()
		return nil, err
	}
	typ, body, err := proto.ReadFrame(conn)
	if err == nil && typ != proto.HelloOK {
		err = fmt.Errorf("%s answered HELLO with %s: %s", addr, typ, body)
	}
	if err != nil {
		conn.Close()
		return nil, err
	}
	var ok proto.HelloOKMsg
	if json.Unmarshal(body, &ok) == nil && ok.Media != "" {
		d.mu.Lock()
		d.media = ok.Media
		d.mu.Unlock()
	}
	conn.SetDeadline(time.Time{})
	return conn, nil
}

// attach makes conn the device's socket and sends the oldest unACKed batch on it: whatever was
// in flight on the old socket may or may not have committed, so it goes again (dedupe answers).
func (d *device) attach(conn net.Conn) {
	d.wmu.Lock()
	d.conn = conn
	d.wmu.Unlock()
	d.mu.Lock()
	d.online, d.inflight, d.waiting = true, nil, false
	d.gen++
	d.mu.Unlock()
	d.pump()
}

// writer moves sends from the queue to the device's pending list. A send is pending from the
// moment it leaves the queue, so a socket that dies under it still has it resent by attach.
func (d *device) writer(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case m := <-d.queue:
			d.mu.Lock()
			d.pending[m.cmid] = m
			d.order = append(d.order, m)
			d.mu.Unlock()
			d.pump()
		}
	}
}

// pump sends the next batch, the head of order, if the device is online and nothing is in flight.
func (d *device) pump() {
	d.mu.Lock()
	if !d.online || d.waiting || d.inflight != nil || len(d.order) == 0 {
		d.mu.Unlock()
		return
	}
	n := min(len(d.order), proto.MaxBatchMsgs)
	d.inflight = append([]*outMsg(nil), d.order[:n]...)
	batch := proto.SendBatchMsg{ConvID: d.conv, Items: make([]proto.SendItem, n)}
	for i, m := range d.inflight {
		batch.Items[i] = proto.SendItem{ClientMsgID: m.cmid, Body: m.body}
	}
	d.mu.Unlock()
	d.write(proto.SendBatch, batch)
}

// pinger keeps the CS read deadline and the registry entry fresh, like every real client.
func (d *device) pinger(ctx context.Context) {
	t := time.NewTicker(tcp.PingEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			d.write(proto.Ping, struct{}{})
		}
	}
}

// write sends one frame if the device is connected. A failed write closes the socket; read then
// returns and run reconnects, and the pending batch goes out again from attach.
func (d *device) write(typ proto.Type, v any) {
	d.wmu.Lock()
	defer d.wmu.Unlock()
	if d.conn == nil {
		return
	}
	d.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if err := proto.WriteFrame(d.conn, typ, v); err != nil {
		d.conn.Close()
	}
}

// read handles frames until the socket fails.
func (d *device) read(ctx context.Context, conn net.Conn) {
	for ctx.Err() == nil {
		conn.SetReadDeadline(time.Now().Add(3 * tcp.PingEvery))
		typ, body, err := proto.ReadFrame(conn)
		if err != nil {
			return
		}
		now := time.Now()
		switch typ {
		case proto.AckBatch:
			var a proto.AckBatchMsg
			if json.Unmarshal(body, &a) == nil {
				d.onAckBatch(a, now)
			}
		case proto.MsgBatch:
			var b proto.MsgBatchMsg
			if json.Unmarshal(body, &b) == nil {
				for _, u := range b.Updates {
					if u.Message != nil {
						d.onDeliver(*u.Message, now)
					}
				}
			}
		}
	}
}

// onAckBatch handles the answer to the batch in flight. "retry" and "rate_limited" committed
// nothing: the same batch goes again after zcli's own backoff (1s, 2s, 4s… with jitter), or the
// server's retry_after_ms if that is longer. Otherwise each send has its verdict: ok and dup are
// ACKed, rejected is final (counted as failed and dropped for good, as zcli does). Then the next
// batch goes.
//
// The backoff is what keeps this a measurement. The first version resent 50ms after every
// "retry": once the cluster slowed down, 640 devices turned each refused send into twenty more,
// tripped their own rate limit 320,000 times in one step, and measured their own retry storm.
func (d *device) onAckBatch(a proto.AckBatchMsg, now time.Time) {
	if a.Status != "" {
		d.mu.Lock()
		batch := d.inflight
		if len(batch) == 0 || d.waiting {
			d.mu.Unlock()
			return
		}
		attempt := batch[0].retries
		for _, m := range batch {
			m.retries++
		}
		d.waiting = true
		gen := d.gen
		d.mu.Unlock()
		for _, m := range batch {
			d.countError(m, a.Status)
		}
		wait := max(appclient.Backoff(attempt), time.Duration(a.RetryAfterMs)*time.Millisecond)
		time.AfterFunc(wait, func() {
			d.mu.Lock()
			if d.gen != gen {
				d.mu.Unlock()
				return
			}
			d.waiting, d.inflight = false, nil
			d.mu.Unlock()
			d.pump()
		})
		return
	}
	for _, it := range a.Items {
		d.mu.Lock()
		m := d.pending[it.ClientMsgID]
		delete(d.pending, it.ClientMsgID)
		if m != nil {
			d.order = without(d.order, m)
		}
		d.mu.Unlock()
		if m == nil {
			continue
		}
		if it.Status == proto.AckRejected {
			d.countError(m, it.Code)
			d.r.failed.Add(1)
			continue
		}
		d.r.recordAck(m, d.idx, it.ServerID, now.Sub(m.due))
	}
	d.mu.Lock()
	d.inflight = nil
	d.mu.Unlock()
	d.pump()
}

// countError counts code against the send's step.
func (d *device) countError(m *outMsg, code string) {
	st := d.r.steps[m.step]
	st.mu.Lock()
	st.errors[code]++
	st.mu.Unlock()
}

// without returns ms without m.
func without(ms []*outMsg, m *outMsg) []*outMsg {
	for i, x := range ms {
		if x == m {
			return append(ms[:i], ms[i+1:]...)
		}
	}
	return ms
}

// onDeliver records a pushed message once per seq. Its latency runs from the send's due time, which
// the sender wrote into the body: both ends live in this process, so they share one clock.
func (d *device) onDeliver(m proto.Message, now time.Time) {
	if m.ConvID != d.conv || m.Sender == d.user {
		return
	}
	d.mu.Lock()
	dup := d.got[m.ServerID]
	d.got[m.ServerID] = true
	d.mu.Unlock()
	if dup {
		d.r.duplicates.Add(1)
		return
	}
	d.r.delivered.Add(1)
	f := strings.Fields(m.Body)
	if len(f) < 3 || f[0] != "load" {
		return
	}
	step, err1 := strconv.Atoi(f[1])
	due, err2 := strconv.ParseInt(f[2], 10, 64)
	if err1 != nil || err2 != nil || step < 0 || step >= len(d.r.steps) {
		return
	}
	st := d.r.steps[step]
	st.mu.Lock()
	st.deliver = append(st.deliver, now.Sub(time.Unix(0, due)))
	st.mu.Unlock()
}

// historyBefore reads the page of the device's conversation just below before (0 = the newest),
// oldest first, over the core's GET /history (v5: there is no SYNC frame any more).
func (d *device) historyBefore(ctx context.Context, before int64) ([]proto.Message, error) {
	d.mu.Lock()
	base := d.media
	d.mu.Unlock()
	if base == "" {
		return nil, errors.New("no core HTTP base from HELLO_OK")
	}
	u := fmt.Sprintf("%s/history?conv_id=%d", base, d.conv)
	if before > 0 {
		u += fmt.Sprintf("&before=%d", before)
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set(proto.HeaderUser, d.user)
	req.Header.Set(proto.HeaderDevice, "load")
	if tok := d.token(); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("history: HTTP %d", resp.StatusCode)
	}
	var page proto.HistoryResult
	err = json.NewDecoder(resp.Body).Decode(&page)
	return page.Messages, err
}

func sleep(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}
