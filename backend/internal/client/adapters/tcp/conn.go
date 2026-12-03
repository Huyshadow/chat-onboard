// Package tcp is the client's connection to a CS node: dial, HELLO, read frames, ping, reconnect
// with backoff, and write frames. It turns each server frame into an application.Event and
// implements application.Commands, so the engine never sees a socket or a JSON body.
package tcp

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"time"

	"github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/ring"
)

// writeTimeout bounds one frame write on the socket. The lag simulator uses the same bound, so a
// delayed frame fails exactly like a direct one.
const writeTimeout = 5 * time.Second

// PingEvery must be well under the CS ReadTimeout (30s) and under typical mobile NAT idle
// timeouts. Real Chat adapts it per carrier (§2b.2); a fixed 10s is fine on a laptop.
const PingEvery = 10 * time.Second

// errOffline is returned when a command needs the socket and there is none right now.
var errOffline = errors.New("offline")

// Config configures one connection. Addrs lists CS nodes; the client rotates through them on
// reconnect, which is how it "fails over" when one CS dies.
type Config struct {
	User, Device string
	Addrs        []string
	Token        string        // device token for HELLO and /media (ZL-M7 A9); "" when auth is off
	RingPick     bool          // order Addrs by consistent hashing of user/device instead of as given (ZL-M7 A11)
	TLS          *tls.Config   // dial the CS over TLS with this config; nil = plain TCP (ZL-M8)
	Lag          time.Duration // simulated one-way network delay on outgoing frames (demo)
	// OnMedia is called after every HELLO_OK that names a media/keys base URL.
	OnMedia func(base string)
	// Pts is the device's pts for HELLO (v5); nil sends 0.
	Pts func() int64
}

// Handler receives the events the frames turn into. application.Engine implements it.
type Handler interface{ Handle(application.Event) }

// Conn is one device's connection state.
type Conn struct {
	cfg Config
	out application.Output
	h   Handler

	mu    sync.Mutex
	conn  net.Conn
	w     io.Writer // conn, or a lagWriter in front of it
	media string    // media service base URL from HELLO_OK (ZL-M3)

	// The catch-up calls (getDifference, history) run on goroutines of their own. runCtx is Run's
	// context (nil before Run and after it returned: no new call starts), and calls counts the
	// ones in flight, so Run can wait for them. Both are guarded by mu.
	runCtx context.Context
	calls  sync.WaitGroup
}

var _ application.Commands = (*Conn)(nil)

// New builds a Conn. Bind gives it the Handler before Run.
func New(cfg Config, out application.Output) *Conn { return &Conn{cfg: cfg, out: out} }

// Bind sets the Handler that receives events (the engine, which needs the Conn as its Commands).
func (c *Conn) Bind(h Handler) { c.h = h }

// Media returns the media service base URL the CS announced, or "".
func (c *Conn) Media() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.media
}

// dialOrder is the order Run tries CS addresses in. As given by default: the demos rely
// on "bob starts on cs-2". With RingPick it is the consistent-hash order of user/device, so each
// device has a stable home CS, adding a CS moves only ~1/N devices, and when a CS dies its
// devices spread over all the others instead of piling onto the next one in the list.
func dialOrder(cfg Config) []string {
	if !cfg.RingPick || len(cfg.Addrs) < 2 {
		return cfg.Addrs
	}
	return ring.New(64, cfg.Addrs...).Order(cfg.User + "/" + cfg.Device)
}

// Run keeps a connection alive forever, until ctx ends. The backoff resets when a session lasted
// long enough to count as healthy, so one blip doesn't leave you waiting 16s next time.
//
// When Run returns, nothing of the Conn is still running: the catch-up calls it started are
// cancelled and awaited, so none can hand an answer to the engine (which saves the state file)
// after the caller considers the client stopped.
func (c *Conn) Run(ctx context.Context) {
	c.mu.Lock()
	c.runCtx = ctx
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		c.runCtx = nil // no new call from here on, so calls.Add can no longer race the Wait
		c.mu.Unlock()
		c.calls.Wait()
	}()
	attempt := 0
	addrs := dialOrder(c.cfg)
	for ctx.Err() == nil {
		addr := addrs[attempt%len(addrs)]
		started := time.Now()
		err := c.session(ctx, addr)
		if ctx.Err() != nil {
			return
		}
		if time.Since(started) > 30*time.Second {
			attempt = 0
		}
		wait := application.Backoff(attempt)
		c.out.Printf("· disconnected from %s (%v); retry in %s", addr, err, wait.Round(100*time.Millisecond))
		attempt++
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

// session runs one connection: dial, HELLO, then the read loop. It returns when the socket
// dies. On connect it tells the engine, which restarts every conversation's send queue from the
// saved outbox (safe because of server-side dedupe) and calls getDifference for what it missed.
func (c *Conn) session(ctx context.Context, addr string) error {
	d := net.Dialer{Timeout: 3 * time.Second}
	var conn net.Conn
	var err error
	if c.cfg.TLS != nil {
		conn, err = (&tls.Dialer{NetDialer: &d, Config: c.cfg.TLS}).DialContext(ctx, "tcp", addr)
	} else {
		conn, err = d.DialContext(ctx, "tcp", addr)
	}
	if err != nil {
		return err
	}
	defer conn.Close()
	var pts int64
	if c.cfg.Pts != nil {
		pts = c.cfg.Pts()
	}
	if err := proto.WriteFrame(conn, proto.Hello, proto.HelloMsg{V: proto.ProtocolVersion, User: c.cfg.User, Device: c.cfg.Device, Token: c.cfg.Token, Pts: pts}); err != nil {
		return err
	}
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	typ, body, err := proto.ReadFrame(conn)
	if err != nil {
		return err
	}
	if typ != proto.HelloOK {
		return fmt.Errorf("handshake: got %v %s", typ, body)
	}
	var ok proto.HelloOKMsg
	json.Unmarshal(body, &ok)
	c.out.Printf("· connected to %s (%s)", ok.Node, addr)
	c.mu.Lock()
	c.media = ok.Media
	c.mu.Unlock()
	if ok.Media != "" && c.cfg.OnMedia != nil {
		c.cfg.OnMedia(ok.Media)
	}

	var w io.Writer = conn
	if c.cfg.Lag > 0 {
		lw := newLagWriter(conn, c.cfg.Lag)
		defer lw.stop()
		w = lw
	}
	c.setConn(conn, w)
	defer func() {
		c.setConn(nil, nil)
		c.h.Handle(application.Disconnected{})
	}()
	c.h.Handle(application.Connected{}) // the engine resends its outbox and calls getDifference

	stop := make(chan struct{})
	defer close(stop)
	go c.pingLoop(stop)
	go func() {
		select {
		case <-ctx.Done():
			conn.Close() // unblocks the ReadFrame below so session can return on shutdown
		case <-stop:
		}
	}()

	for {
		conn.SetReadDeadline(time.Now().Add(3 * PingEvery))
		typ, body, err := proto.ReadFrame(conn)
		if err != nil {
			return err
		}
		c.onFrame(typ, body)
	}
}

// pingLoop sends PING until stop closes. The PING keeps the NAT mapping alive and refreshes
// our registry TTL on the CS; a missing PONG shows up as the read deadline firing.
func (c *Conn) pingLoop(stop <-chan struct{}) {
	t := time.NewTicker(PingEvery)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
			c.write(proto.Ping, struct{}{})
		}
	}
}

// setConn swaps the current socket (nil = offline).
func (c *Conn) setConn(conn net.Conn, w io.Writer) {
	c.mu.Lock()
	c.conn, c.w = conn, w
	c.mu.Unlock()
}

// write sends one frame if connected. The mutex makes the frame write atomic with respect to
// the ping goroutine and the stdin goroutine.
//
// Any write error closes the socket (review finding #7). A timed-out write may have sent half
// a frame, and every later frame on that stream would be misread by the server. Closing makes
// the read loop fail, and Run reconnects with a clean stream.
func (c *Conn) write(typ proto.Type, v any) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn == nil {
		return errOffline
	}
	c.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
	err := proto.WriteFrame(c.w, typ, v)
	if err != nil {
		c.conn.Close()
	}
	return err
}
