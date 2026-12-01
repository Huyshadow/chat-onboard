package sim

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"math"
	mrand "math/rand/v2"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	clienthttp "github.com/huydang/backend/internal/client/adapters/http"
	"github.com/huydang/backend/internal/client/adapters/tcp"
	appclient "github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/auth"
)

// user is one simulated person with one device: a socket that comes and goes, and the client
// state a real chat app keeps per conversation (cursor, what arrived above a gap, a catch-up in
// flight). It makes the traffic real apps make (v5): on every connect a getDifference snapshot
// (the conversation heads) then history for the conversations that moved, history on a gap that
// does not close, DELIVERED and READ, resends after "retry".
type user struct {
	r     *runner
	idx   int
	name  string
	convs []int64 // this user's conversations; ones[] and groups[] index into it
	ones  []int64
	group []int64
	addrs []string
	rng   *mrand.Rand // only the user's own goroutines use it, under mu

	wake chan struct{} // nudges the session loop when the user comes back online

	wmu  sync.Mutex
	conn net.Conn

	mu         sync.Mutex
	wantOnline bool
	session    time.Time // when the current session's HELLO_OK arrived; zero while offline
	everOnline bool
	pending    map[string]*outMsg
	outq       map[int64][]*outMsg      // per conv: the unACKed sends in press order; the next batch is the head
	inflight   map[int64][]*outMsg      // per conv: the one SEND_BATCH on the socket (v6)
	waiting    map[int64]bool           // per conv: a resend of the batch is scheduled
	gen        int                      // socket generation: a resend timer of an older socket does nothing
	cursor     map[int64]int64          // highest seq with nothing missing below it
	got        map[int64]map[int64]bool // every seq this device has (own sends included)
	maxSeen    map[int64]int64          // highest seq seen, to spot a gap
	syncing    map[int64]bool
	mine       map[int64][]int64 // own recent seqs per conv, for recalls
	readAt     map[int64]int64   // highest READ sent per conv
	readTimer  map[int64]bool
	dirty      map[int64]bool // convs whose DELIVERED is due
	catchup    *catchup
	sent       int
	stormed    bool                 // the next reconnect is the storm's: its catch-up is measured apart
	receipts   map[receiptKey]int64 // highest read_id seen per (conv, reader), so one READ counts once
	own        map[int64][]int64    // every seq this user sent, per conv, in ACK order
}

type receiptKey struct {
	conv int64
	user string
}

// catchup is one reconnect's promise: everything the snapshot's heads said was waiting is on screen.
type catchup struct {
	start   time.Time
	targets map[int64]int64 // conv → last server_id from the too_far snapshot
	login   bool            // the first connect of the run (not a reconnect)
	storm   bool            // the reconnect after the storm dropped this socket
}

// outMsg is one send waiting for its ACK. due is when the person pressed "send": every latency is
// measured from it, so a slow cluster can't hide its stall in the client's queue.
type outMsg struct {
	conv    int64
	msg     proto.SendItem
	due     time.Time
	phase   string
	retries int
	recall  bool
}

func newUser(r *runner, i int) *user {
	u := &user{r: r, idx: i, name: r.g.user(i), wake: make(chan struct{}, 1),
		rng:     mrand.New(mrand.NewPCG(uint64(r.cfg.Seed), uint64(i)+1)),
		pending: map[string]*outMsg{}, outq: map[int64][]*outMsg{}, inflight: map[int64][]*outMsg{}, waiting: map[int64]bool{},
		cursor: map[int64]int64{}, got: map[int64]map[int64]bool{},
		maxSeen: map[int64]int64{}, syncing: map[int64]bool{}, mine: map[int64][]int64{},
		readAt: map[int64]int64{}, readTimer: map[int64]bool{}, dirty: map[int64]bool{},
		receipts: map[receiptKey]int64{}, own: map[int64][]int64{}}
	for _, k := range r.g.byUser[i] {
		c := r.g.convs[k]
		u.convs = append(u.convs, c.ID)
		u.got[c.ID] = map[int64]bool{}
		if c.Group {
			u.group = append(u.group, c.ID)
		} else {
			u.ones = append(u.ones, c.ID)
		}
	}
	for k := range r.cfg.CS {
		u.addrs = append(u.addrs, r.cfg.CS[(i+k)%len(r.cfg.CS)])
	}
	return u
}

func (u *user) token() string {
	if u.r.cfg.AuthSecret == nil {
		return ""
	}
	now := time.Now()
	return auth.Mint(u.r.cfg.AuthSecret, auth.Claims{Sub: u.name, Dev: "sim", Iss: auth.Issuer, Aud: auth.Audience,
		Iat: now.Unix(), Exp: now.Add(2 * time.Hour).Unix()})
}

// setOnline is the person opening (true) or closing (false) the app. Closing drops the socket
// at once; opening wakes the session loop, which connects and catches up.
func (u *user) setOnline(on bool) {
	u.mu.Lock()
	u.wantOnline = on
	u.mu.Unlock()
	if on {
		select {
		case u.wake <- struct{}{}:
		default:
		}
		return
	}
	u.drop()
}

// drop closes the socket without the person doing anything: a network blip. The session loop
// sees the read fail and reconnects, like every mobile app does.
func (u *user) drop() {
	u.wmu.Lock()
	if u.conn != nil {
		u.conn.Close()
	}
	u.wmu.Unlock()
}

func (u *user) online() bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	return !u.session.IsZero()
}

// life is the session loop: wait until the person wants to be online, connect, read until the
// socket dies, repeat. Unplanned drops reconnect after a short jittered pause (a whole office
// reconnecting in the same millisecond is its own outage).
func (u *user) life(ctx context.Context) {
	for n := 0; ctx.Err() == nil; n++ {
		u.mu.Lock()
		want := u.wantOnline
		u.mu.Unlock()
		if !want {
			select {
			case <-ctx.Done():
				return
			case <-u.wake:
			}
			continue
		}
		start := time.Now()
		conn, node, err := u.dial(ctx, u.addrs[n%len(u.addrs)])
		if err != nil {
			u.r.count("connect_failed", 1)
			sleep(ctx, time.Duration(200+u.jitter(300))*time.Millisecond)
			continue
		}
		hello := time.Now()
		u.r.rec.add("connect", u.r.phase(), hello.Sub(start))
		u.r.nodeOf(node)
		u.attach(conn, hello)
		u.read(ctx, conn)
		u.detach(conn)
		u.mu.Lock()
		unplanned := u.wantOnline
		u.mu.Unlock()
		if unplanned && ctx.Err() == nil {
			u.r.count("reconnects", 1)
			sleep(ctx, time.Duration(u.jitter(1000))*time.Millisecond)
		}
	}
}

func (u *user) jitter(n int) int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.rng.IntN(n)
}

// dial connects and does the HELLO handshake.
func (u *user) dial(ctx context.Context, addr string) (net.Conn, string, error) {
	dl := net.Dialer{Timeout: 5 * time.Second}
	conn, err := dl.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, "", err
	}
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	if err := proto.WriteFrame(conn, proto.Hello, proto.HelloMsg{V: proto.ProtocolVersion, User: u.name, Device: "sim", Token: u.token()}); err != nil {
		conn.Close()
		return nil, "", err
	}
	typ, body, err := proto.ReadFrame(conn)
	if err == nil && typ != proto.HelloOK {
		err = fmt.Errorf("%s answered HELLO with %s: %s", addr, typ, body)
	}
	if err != nil {
		conn.Close()
		return nil, "", err
	}
	var ok proto.HelloOKMsg
	json.Unmarshal(body, &ok)
	conn.SetDeadline(time.Time{})
	return conn, ok.Node, nil
}

// attach makes conn the session: resend every conversation's oldest unACKed batch (same
// client_msg_ids: the server's dedupe makes that safe) and ask the conversation heads what changed
// while away.
func (u *user) attach(conn net.Conn, hello time.Time) {
	u.wmu.Lock()
	u.conn = conn
	u.wmu.Unlock()
	u.mu.Lock()
	u.session = hello
	login := !u.everOnline
	u.everOnline = true
	u.catchup = &catchup{start: hello, login: login, storm: u.stormed}
	u.stormed = false
	clear(u.syncing)
	clear(u.inflight)
	clear(u.waiting)
	u.gen++
	convs := make([]int64, 0, len(u.outq))
	for c := range u.outq {
		convs = append(convs, c)
	}
	u.mu.Unlock()
	for _, c := range convs {
		u.pump(c)
	}
	go u.heads(hello)
}

func (u *user) detach(conn net.Conn) {
	u.wmu.Lock()
	if u.conn == conn {
		u.conn = nil
	}
	u.wmu.Unlock()
	conn.Close()
	u.mu.Lock()
	u.session = time.Time{}
	u.catchup = nil
	u.mu.Unlock()
}

// write sends one frame if connected; a failed write closes the socket and the session loop
// reconnects.
func (u *user) write(typ proto.Type, v any) bool {
	u.wmu.Lock()
	defer u.wmu.Unlock()
	if u.conn == nil {
		return false
	}
	u.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if err := proto.WriteFrame(u.conn, typ, v); err != nil {
		u.conn.Close()
		return false
	}
	return true
}

func (u *user) read(ctx context.Context, conn net.Conn) {
	stopPing := make(chan struct{})
	defer close(stopPing)
	go func() {
		t := time.NewTicker(tcp.PingEvery)
		defer t.Stop()
		for {
			select {
			case <-stopPing:
				return
			case <-t.C:
				u.write(proto.Ping, struct{}{})
			}
		}
	}()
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
				u.onAckBatch(a, now)
			}
		case proto.MsgBatch:
			var b proto.MsgBatchMsg
			if json.Unmarshal(body, &b) == nil {
				for _, up := range b.Updates {
					if up.Message != nil {
						u.apply(*up.Message, true, now)
					}
				}
			}
		case proto.SyncNeeded:
			u.r.count("sync_needed", 1)
			go u.heads(now)
		case proto.Receipt:
			var rc proto.ReceiptMsg
			if json.Unmarshal(body, &rc) == nil {
				u.onReceipt(rc, now)
			}
		case proto.Error:
			var e proto.ErrorMsg
			if json.Unmarshal(body, &e) == nil {
				u.onError(e)
			}
		}
	}
}

// --- sending -------------------------------------------------------------------------------

// actions is the person's own clock: Poisson arrivals at the current phase's rate, open loop
// (the next "press send" time doesn't wait for the last ACK). Offline people don't send.
func (u *user) actions(ctx context.Context) {
	next := time.Now()
	for ctx.Err() == nil {
		rate := u.r.rate()
		if rate < 0 {
			return
		}
		if rate == 0 {
			sleep(ctx, 200*time.Millisecond)
			next = time.Now()
			continue
		}
		u.mu.Lock()
		gap := u.rng.ExpFloat64() / rate
		roll := u.rng.Float64()
		u.mu.Unlock()
		next = next.Add(time.Duration(gap * float64(time.Second)))
		if d := time.Until(next); d > 0 {
			sleep(ctx, d)
		}
		if ctx.Err() != nil || u.r.rate() <= 0 || !u.online() {
			continue
		}
		switch {
		case roll < u.r.cfg.RecallProb:
			u.recall(next)
		case roll < u.r.cfg.RecallProb+u.r.cfg.FileProb:
			go u.sendFile(ctx)
		default:
			u.sendText(next)
		}
	}
}

func (u *user) pickConv() int64 {
	u.mu.Lock()
	defer u.mu.Unlock()
	if len(u.group) == 0 || (len(u.ones) > 0 && u.rng.Float64() < 0.7) {
		return u.ones[u.rng.IntN(len(u.ones))]
	}
	return u.group[u.rng.IntN(len(u.group))]
}

// body carries the due time, so whoever receives it (Go or DeskFlow, same machine, same clock)
// can tell how long it took to reach them.
func (u *user) body(due time.Time, what string) string {
	u.mu.Lock()
	u.sent++
	pad := u.rng.IntN(100)
	n := u.sent
	u.mu.Unlock()
	return fmt.Sprintf("sim %d %s %d-%d %s", due.UnixNano(), what, u.idx, n, strings.Repeat("·", pad))
}

func (u *user) sendText(due time.Time) {
	u.queue(&outMsg{due: due, conv: u.pickConv(), msg: proto.SendItem{ClientMsgID: uuid.NewString(), Body: u.body(due, "text")}})
}

// recall withdraws one of the user's recent messages. The rule (own message, within 24h, once)
// always holds here, so a refusal would be a bug.
func (u *user) recall(due time.Time) {
	u.mu.Lock()
	var conv, seq int64
	for _, c := range u.convs {
		if s := u.mine[c]; len(s) > 0 {
			conv, seq = c, s[len(s)-1]
			u.mine[c] = s[:len(s)-1]
			break
		}
	}
	u.mu.Unlock()
	if seq == 0 {
		u.sendText(due)
		return
	}
	u.r.noteRecall(conv, seq, due)
	u.queue(&outMsg{due: due, recall: true, conv: conv, msg: proto.SendItem{ClientMsgID: uuid.NewString(), Kind: proto.KindRecall, RefSeq: seq}})
}

// sendFile writes a fresh file (a new photo each time, so content addressing can't skip it),
// uploads it to a core's /media like zcli and DeskFlow do, then sends the reference.
func (u *user) sendFile(ctx context.Context) {
	f, err := os.CreateTemp("", "chat-sim-*.jpg")
	if err != nil {
		return
	}
	defer os.Remove(f.Name())
	_, err = io.CopyN(f, rand.Reader, int64(u.r.cfg.FileSize))
	f.Close()
	if err != nil {
		return
	}
	first := u.idx % len(u.r.cfg.Cores)
	cores := append([]string{}, u.r.cfg.Cores[first:]...)
	cores = append(cores, u.r.cfg.Cores[:first]...)
	start := time.Now()
	att, err := clienthttp.UploadWithToken(ctx, cores[0], u.name, "sim", u.token(), f.Name(), cores[1:]...)
	if err != nil {
		u.r.count("upload_failed", 1)
		u.r.errorf("upload %s: %v", filepath.Base(f.Name()), err)
		return
	}
	u.r.count("uploads", 1)
	due := time.Now()
	u.r.rec.add("upload", u.r.phase(), due.Sub(start))
	u.queue(&outMsg{due: due, conv: u.pickConv(), msg: proto.SendItem{ClientMsgID: uuid.NewString(), Body: u.body(due, "file"), Attachment: &att}})
}

func (u *user) queue(m *outMsg) {
	m.phase = u.r.phase()
	u.mu.Lock()
	u.pending[m.msg.ClientMsgID] = m
	u.outq[m.conv] = append(u.outq[m.conv], m)
	u.mu.Unlock()
	u.r.count("sent", 1)
	u.pump(m.conv)
}

// pump sends conv's next batch if none is in flight (v6: one SEND_BATCH per conversation, up to
// proto.MaxBatchMsgs, a recall alone). A failed write leaves the batch "in flight": the socket is
// gone and attach starts every conversation again.
func (u *user) pump(conv int64) {
	u.mu.Lock()
	q := u.outq[conv]
	if u.inflight[conv] != nil || u.waiting[conv] || len(q) == 0 {
		u.mu.Unlock()
		return
	}
	n := 0
	for n < len(q) && n < proto.MaxBatchMsgs {
		if q[n].recall {
			if n == 0 {
				n = 1
			}
			break
		}
		n++
	}
	batch := append([]*outMsg(nil), q[:n]...)
	u.inflight[conv] = batch
	u.mu.Unlock()
	in := proto.SendBatchMsg{ConvID: conv, Items: make([]proto.SendItem, n)}
	for i, m := range batch {
		in.Items[i] = m.msg
	}
	u.write(proto.SendBatch, in)
}

// onAckBatch: "retry" and "rate_limited" committed nothing; the same batch goes again after zcli's
// backoff or the server's retry_after_ms. Otherwise each send has its verdict: ok and dup are
// ACKed, rejected is final. Then the conversation's next batch goes.
func (u *user) onAckBatch(a proto.AckBatchMsg, now time.Time) {
	conv := a.ConvID
	if a.Status != "" {
		u.mu.Lock()
		batch := u.inflight[conv]
		if len(batch) == 0 || u.waiting[conv] {
			u.mu.Unlock()
			return
		}
		attempt := batch[0].retries
		for _, m := range batch {
			m.retries++
		}
		u.waiting[conv] = true
		gen := u.gen
		u.mu.Unlock()
		u.r.countErr(a.Status)
		wait := max(appclient.Backoff(attempt), time.Duration(a.RetryAfterMs)*time.Millisecond)
		time.AfterFunc(wait, func() {
			u.mu.Lock()
			if u.gen != gen {
				u.mu.Unlock()
				return
			}
			delete(u.waiting, conv)
			delete(u.inflight, conv)
			u.mu.Unlock()
			u.pump(conv)
		})
		return
	}
	for _, it := range a.Items {
		u.mu.Lock()
		m := u.pending[it.ClientMsgID]
		delete(u.pending, it.ClientMsgID)
		if m != nil {
			u.outq[conv] = without(u.outq[conv], m)
			if len(u.outq[conv]) == 0 {
				delete(u.outq, conv)
			}
		}
		u.mu.Unlock()
		if m == nil {
			continue
		}
		if it.Status == proto.AckRejected {
			u.r.countErr(it.Code)
			u.r.count("send_failed", 1)
			u.r.errorf("%s send %s in conv %d refused: %s", u.name, it.ClientMsgID, conv, it.Code)
			continue
		}
		u.onAck(m, conv, it.ServerID, now)
	}
	u.mu.Lock()
	delete(u.inflight, conv)
	u.mu.Unlock()
	u.pump(conv)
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

// onAck records one ACKed send (ok or dup) of conv at seq.
func (u *user) onAck(m *outMsg, conv, seq int64, now time.Time) {
	u.mu.Lock()
	u.mine[conv] = append(u.mine[conv], seq)
	if len(u.mine[conv]) > 20 {
		u.mine[conv] = u.mine[conv][1:]
	}
	if !m.recall {
		u.own[conv] = append(u.own[conv], seq)
	} else {
		s := u.mine[conv]
		u.mine[conv] = s[:len(s)-1] // a recall event can't itself be recalled
	}
	u.mu.Unlock()
	u.r.rec.add("ack", m.phase, now.Sub(m.due))
	u.r.recordAck(conv, seq, u.idx)
	u.see(conv, seq, now)
}

// onError counts a failed request (a READ or DELIVERED). Since v6 a send is never answered by an
// ERROR: SEND_BATCH always gets an ACK_BATCH.
func (u *user) onError(e proto.ErrorMsg) {
	u.r.count("request_errors", 1)
}

// --- receiving -----------------------------------------------------------------------------

// apply takes one message, live (MSG_BATCH) or from a history page: dedupe, measure, advance the cursor, and
// react like a person (DELIVERED soon, READ sometimes, open the photo sometimes).
func (u *user) apply(m proto.Message, live bool, now time.Time) {
	u.mu.Lock()
	seen, mine := u.got[m.ConvID]
	if !mine {
		u.mu.Unlock()
		return
	}
	if seen[m.ServerID] {
		u.mu.Unlock()
		if live {
			u.r.count("duplicates", 1)
		}
		return
	}
	session := u.session
	u.mu.Unlock()

	if m.Kind == proto.KindRecall {
		if due, ok := u.r.recallDue(m.ConvID, m.RefSeq); ok && !session.IsZero() && !session.After(due) {
			u.r.rec.add("recall", u.r.phaseAt(due), now.Sub(due))
		}
	} else if due, what, ok := parseBody(m.Body); ok && !session.IsZero() && !session.After(due) {
		u.r.rec.add("deliver", u.r.phaseAt(due), now.Sub(due))
		if what == "file" && m.Attachment != nil && u.jitter(5) == 0 {
			go u.openFile(m.Attachment.MediaID)
		}
	}
	if !live {
		u.r.count("via_sync", 1)
	}
	u.see(m.ConvID, m.ServerID, now)
	if m.Sender != u.name {
		u.markDirty(m.ConvID)
	}
}

// see records seq as present and advances the cursor; a seq beyond cursor+1 is a gap, which a
// short wait usually closes (two fan-outs racing); if not, history repairs it.
func (u *user) see(conv, seq int64, now time.Time) {
	u.mu.Lock()
	u.got[conv][seq] = true
	u.maxSeen[conv] = max(u.maxSeen[conv], seq)
	for u.got[conv][u.cursor[conv]+1] {
		u.cursor[conv]++
	}
	gap := u.cursor[conv] < u.maxSeen[conv]
	u.mu.Unlock()
	if gap {
		time.AfterFunc(300*time.Millisecond, func() {
			u.mu.Lock()
			still := u.cursor[conv] < u.maxSeen[conv]
			u.mu.Unlock()
			if still && u.requestSync(conv) {
				u.r.count("gap_syncs", 1)
			}
		})
	}
	u.checkCatchup(now)
}

// requestSync reads conv's history from the newest message back to the cursor, unless a read is
// already in flight for conv (the one-in-flight rule stops a catch-up storm). It runs the HTTP
// calls on its own goroutine and applies the result there.
func (u *user) requestSync(conv int64) bool {
	u.mu.Lock()
	if u.syncing[conv] || u.session.IsZero() {
		u.mu.Unlock()
		return false
	}
	u.syncing[conv] = true
	from := u.cursor[conv]
	u.mu.Unlock()
	u.r.count("syncs", 1)
	go func() {
		msgs, complete, err := u.history(conv, from)
		if err != nil {
			u.r.count("sync_errors", 1)
			u.mu.Lock()
			u.syncing[conv] = false
			u.mu.Unlock()
			time.AfterFunc(500*time.Millisecond, func() { u.requestSync(conv) })
			return
		}
		u.onHistory(conv, from, msgs, complete, time.Now())
	}()
	return true
}

// historyPages bounds one catch-up read: 40 pages of 50.
const historyPages = 40

// history reads conv's messages after from, oldest first, page by page from the newest (GET
// /history). complete says the read reached from (or the conversation's start); false means it
// stopped at historyPages.
func (u *user) history(conv, from int64) ([]proto.Message, bool, error) {
	var out []proto.Message
	var before int64
	for range historyPages {
		u2 := fmt.Sprintf("%s/history?conv_id=%d", u.core(), conv)
		if before > 0 {
			u2 += fmt.Sprintf("&before=%d", before)
		}
		var page proto.HistoryResult
		if err := u.getJSON(u2, &page); err != nil {
			return nil, false, err
		}
		keep := page.Messages[:0:0]
		for _, m := range page.Messages {
			if m.ServerID > from {
				keep = append(keep, m)
			}
		}
		out = append(keep, out...)
		if len(page.Messages) == 0 || len(keep) < len(page.Messages) || len(page.Messages) < 50 {
			return out, true, nil
		}
		before = page.Messages[0].ServerID
	}
	return out, false, nil
}

// onHistory applies a history read and decides whether to read again. A complete read that starts
// beyond from+1 proves a hole in the Log: skip it (zcli's rule) and count it.
func (u *user) onHistory(conv, from int64, msgs []proto.Message, complete bool, now time.Time) {
	u.mu.Lock()
	if len(msgs) > 0 && complete && from == u.cursor[conv] && msgs[0].ServerID > from+1 {
		u.r.count("log_holes", msgs[0].ServerID-from-1)
		u.cursor[conv] = msgs[0].ServerID - 1
	}
	u.mu.Unlock()
	for _, m := range msgs {
		u.apply(m, false, now)
	}
	u.mu.Lock()
	u.syncing[conv] = false
	again := !complete || u.cursor[conv] < u.maxSeen[conv]
	if c := u.catchup; c != nil && u.cursor[conv] < c.targets[conv] {
		again = again || len(msgs) > 0
		if len(msgs) == 0 {
			// The heads promised more than the Log returns: the head ran ahead of a hole.
			u.cursor[conv] = c.targets[conv]
			u.r.count("inbox_ahead_of_log", 1)
		}
	}
	u.mu.Unlock()
	if again {
		u.requestSync(conv)
	}
	u.checkCatchup(now)
}

// heads starts the catch-up of a connect (or a SYNC_NEEDED): GET /difference?pts=0, whose too_far
// snapshot lists every conversation's head (the sim keeps no pts; it reads history per
// conversation), then history for each that moved past the cursor.
func (u *user) heads(start time.Time) {
	var d proto.DifferenceResult
	if err := u.getJSON(u.core()+"/difference?pts=0", &d); err != nil || d.TooFar == nil {
		u.r.count("sync_errors", 1)
		return
	}
	u.mu.Lock()
	c := u.catchup
	var todo []int64
	if c != nil {
		c.targets = map[int64]int64{}
	}
	for _, h := range d.TooFar.Convs {
		if _, mine := u.got[h.ConvID]; mine && h.LastServerID > u.cursor[h.ConvID] {
			if c != nil {
				c.targets[h.ConvID] = h.LastServerID
			}
			u.maxSeen[h.ConvID] = max(u.maxSeen[h.ConvID], h.LastServerID)
			todo = append(todo, h.ConvID)
		}
	}
	u.mu.Unlock()
	for _, conv := range todo {
		u.requestSync(conv)
	}
	u.checkCatchup(start)
}

// core is this user's core HTTP base (the same one its uploads use first).
func (u *user) core() string { return u.r.cfg.Cores[u.idx%len(u.r.cfg.Cores)] }

// getJSON GETs one catch-up endpoint as this user's device and decodes the answer.
func (u *user) getJSON(url string, out any) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set(proto.HeaderUser, u.name)
	req.Header.Set(proto.HeaderDevice, "sim")
	if tok := u.token(); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s: HTTP %d", url, resp.StatusCode)
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

func (u *user) checkCatchup(now time.Time) {
	u.mu.Lock()
	c := u.catchup
	if c == nil || c.targets == nil {
		u.mu.Unlock()
		return
	}
	for conv, last := range c.targets {
		if u.cursor[conv] < last {
			u.mu.Unlock()
			return
		}
	}
	u.catchup = nil
	u.mu.Unlock()
	switch {
	case c.login:
		u.r.rec.add("catchup_login", u.r.phase(), now.Sub(c.start))
	case c.storm:
		u.r.rec.add("catchup_storm", u.r.phase(), now.Sub(c.start))
	default:
		u.r.rec.add("catchup", u.r.phase(), now.Sub(c.start))
	}
}

// onReceipt measures "seen": from the reader's READ to this sender's RECEIPT. Only a RECEIPT
// that newly covers one of this user's own messages is a "seen" moment: one that only moves
// delivered_seq, repeats a read_seq, or arrives later for another reason (the reader's
// DELIVERED of a newer message) would time an old READ and report it as slow.
func (u *user) onReceipt(rc proto.ReceiptMsg, now time.Time) {
	k := receiptKey{rc.ConvID, rc.User}
	u.mu.Lock()
	prev := u.receipts[k]
	fresh := false
	for _, s := range u.own[rc.ConvID] {
		if s > prev && s <= rc.ReadID {
			fresh = true
			break
		}
	}
	u.receipts[k] = max(prev, rc.ReadID)
	u.mu.Unlock()
	if !fresh {
		return
	}
	if at, ok := u.r.readSent(rc.ConvID, rc.User, rc.ReadID); ok {
		u.r.rec.add("receipt", u.r.phaseAt(at), now.Sub(at))
	}
}

// markDirty schedules DELIVERED (batched, like zcli: one frame per conversation per 300ms) and,
// sometimes, a READ after a human pause.
func (u *user) markDirty(conv int64) {
	u.mu.Lock()
	first := len(u.dirty) == 0
	u.dirty[conv] = true
	read := !u.readTimer[conv] && u.rng.Float64() < u.r.cfg.ReadProb
	pause := time.Duration(300+u.rng.IntN(2700)) * time.Millisecond
	if read {
		u.readTimer[conv] = true
	}
	u.mu.Unlock()
	if first {
		time.AfterFunc(300*time.Millisecond, u.flushDelivered)
	}
	if read {
		time.AfterFunc(pause, func() { u.sendRead(conv) })
	}
}

func (u *user) flushDelivered() {
	u.mu.Lock()
	type d struct{ conv, seq int64 }
	var out []d
	for conv := range u.dirty {
		out = append(out, d{conv, u.cursor[conv]})
	}
	clear(u.dirty)
	u.mu.Unlock()
	// v1/3: every chat with something owed in one DELIVERED, at most 50 per frame.
	for len(out) > 0 {
		n := min(len(out), proto.MaxDeliveredItems)
		m := proto.DeliveredMsg{Items: make([]proto.DeliveredItem, n)}
		for i, x := range out[:n] {
			m.Items[i] = proto.DeliveredItem{ConvID: x.conv, UpTo: x.seq}
		}
		out = out[n:]
		u.write(proto.Delivered, m)
	}
}

func (u *user) sendRead(conv int64) {
	u.mu.Lock()
	u.readTimer[conv] = false
	seq := u.cursor[conv]
	fresh := seq > u.readAt[conv] && !u.session.IsZero()
	if fresh {
		u.readAt[conv] = seq
	}
	u.mu.Unlock()
	if !fresh {
		return
	}
	u.r.noteRead(conv, u.name, seq, time.Now())
	u.write(proto.Read, proto.ReadMsg{ConvID: conv, UpTo: seq})
}

// openFile is the recipient tapping the photo: a Range request for the first 64 KiB, as an image
// viewer or video player does. A file still being scanned (409) is retried, as the app would
// show "processing…" and try again. Transient failures rotate through configured cores
// sharing the media bytes, instead of waiting only for a dead core to restart.
func (u *user) openFile(mediaID string) {
	start := time.Now()
	for attempt := 0; attempt < 10; attempt++ {
		core := u.r.cfg.Cores[(u.idx+1+attempt)%len(u.r.cfg.Cores)]
		req, _ := http.NewRequest(http.MethodGet, core+"/media/"+mediaID, nil)
		req.Header.Set("Range", "bytes=0-65535")
		if tok := u.token(); tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		} else {
			req.Header.Set("X-Chat-User", u.name)
			req.Header.Set("X-Chat-Device", "sim")
		}
		resp, err := http.DefaultClient.Do(req)
		if err == nil {
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			if resp.StatusCode == http.StatusPartialContent || resp.StatusCode == http.StatusOK {
				u.r.rec.add("media_get", u.r.phase(), time.Since(start))
				u.r.count("media_gets", 1)
				return
			}
			if resp.StatusCode != http.StatusConflict && resp.StatusCode != http.StatusServiceUnavailable && resp.StatusCode != http.StatusBadGateway && resp.StatusCode != http.StatusGatewayTimeout {
				u.r.count("media_get_failed", 1)
				u.r.errorf("%s GET /media/%s: %d", u.name, mediaID, resp.StatusCode)
				return
			}
		}
		time.Sleep(300 * time.Millisecond)
	}
	u.r.count("media_get_failed", 1)
}

// parseBody reads "sim <due_ns> <what> ..." (Go users and DeskFlow's fleet both write it).
func parseBody(b string) (time.Time, string, bool) {
	f := strings.Fields(b)
	if len(f) < 3 || f[0] != "sim" {
		return time.Time{}, "", false
	}
	ns, err := strconv.ParseInt(f[1], 10, 64)
	if err != nil || ns <= 0 || ns > math.MaxInt64/2 {
		return time.Time{}, "", false
	}
	return time.Unix(0, ns), f[2], true
}

func sleep(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}
