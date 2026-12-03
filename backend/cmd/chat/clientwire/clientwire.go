// Package clientwire composes the reference client (zcli): the engine, the TCP adapter, the
// terminal, the state file, the end-to-end encryption session and the upload. It is the client
// unit's composition root, like corewire is the core's; cmd/chat and the tests that need a real
// client call Run.
package clientwire

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"path/filepath"
	"sync"
	"time"

	"github.com/huydang/backend/internal/client/adapters/cryptosession"
	"github.com/huydang/backend/internal/client/adapters/filesystem"
	"github.com/huydang/backend/internal/client/adapters/tcp"
	"github.com/huydang/backend/internal/client/adapters/terminal"
	appclient "github.com/huydang/backend/internal/client/application"
)

// Options configure one zcli instance. Addrs lists CS nodes; the client rotates through
// them on reconnect, which is how it "fails over" when one CS dies.
type Options struct {
	User      string
	Device    string
	Addrs     []string
	StatePath string
	In        io.Reader
	Out       io.Writer
	Batch     int           // max messages per SEND_BATCH; 0 = MaxBatch
	Lag       time.Duration // simulated one-way network delay on outgoing frames (demo)
	Token     string        // device token for HELLO and /media (ZL-M7 A9); "" when auth is off
	RingPick  bool          // order Addrs by consistent hashing of user/device instead of as given (ZL-M7 A11)
	TLS       *tls.Config   // dial the CS over TLS with this config; nil = plain TCP (ZL-M8)

	// RetryBackoff and SlowRetry shrink the go-back waits in tests; nil and 0 keep the defaults.
	RetryBackoff func(attempt int) time.Duration
	SlowRetry    time.Duration
}

// Run starts the client and blocks until the user types quit, stdin closes, or ctx ends.
// When it returns, nothing of the client is still running.
func Run(ctx context.Context, opt Options) error {
	st, err := appclient.LoadState(filesystem.NewFileStateStore(opt.StatePath))
	if err != nil {
		return err
	}
	// ctx ends the network side AND the key loading below; cancel runs when Run returns.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	term := terminal.New(opt.Out)
	var (
		eng    *appclient.Engine
		keysUp sync.Once      // starts loading the keys on the first HELLO_OK that names a media URL
		keysWG sync.WaitGroup // the key loading goroutine, which Run must outlive
		crypto *cryptosession.Crypto
	)
	conn := tcp.New(tcp.Config{User: opt.User, Device: opt.Device, Addrs: opt.Addrs, Token: opt.Token,
		RingPick: opt.RingPick, TLS: opt.TLS, Lag: opt.Lag, Pts: st.GetPts,
		OnMedia: func(base string) {
			keysUp.Do(func() {
				// Add runs inside conn.Run's goroutine, before netDone closes, so it happens before
				// the keysWG.Wait below: no loader can start after Run began waiting.
				keysWG.Add(1)
				go func() {
					defer keysWG.Done()
					crypto = startCrypto(ctx, term, eng, opt, base)
				}()
			})
		}}, term)
	eng = appclient.NewEngine(st, conn, term, nil, appclient.EngineOptions{User: opt.User, Device: opt.Device,
		Batch: opt.Batch, Lag: opt.Lag, RetryBackoff: opt.RetryBackoff, SlowRetry: opt.SlowRetry})
	conn.Bind(eng)
	repl := &terminal.Repl{In: opt.In, Out: term, Eng: eng,
		Files: &terminal.Files{Eng: eng, Out: term, Media: conn.Media, User: opt.User, Device: opt.Device, Token: opt.Token,
			TempDir: filepath.Dir(opt.StatePath)}}

	netDone := make(chan struct{})
	go func() {
		defer close(netDone)
		conn.Run(ctx)
	}()
	term.Printf("zcli %s/%s — type 'help'", opt.User, opt.Device)
	err = repl.Run(ctx)
	// Stop the network side and WAIT for it before returning: otherwise a frame arriving
	// during quit could still be writing the state file after Run returned.
	cancel()
	<-netDone
	// The same goes for the key loading: it writes <user>-<device>.keys.json (and its .lock) next to
	// the state file and holds the key file lock. ctx is cancelled, so an unanswered key directory
	// does not delay the quit; wait for the goroutine, then free the lock.
	keysWG.Wait()
	if crypto != nil {
		crypto.Close()
	}
	eng.Stop()
	return err
}

// startCrypto loads or creates this device's keys once the media/keys base URL is known
// (HELLO_OK). It runs in the background: E2EE is unavailable until it finishes, plain
// conversations work regardless. ctx is the client's own, so quitting aborts a load that is still
// waiting for the key directory. It returns the Crypto (nil on failure) so Run can release its
// key file lock on the way out.
func startCrypto(ctx context.Context, out appclient.Output, eng *appclient.Engine, opt Options, base string) *cryptosession.Crypto {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cr, err := cryptosession.NewCrypto(ctx, base, opt.User, opt.Device, opt.Token, opt.StatePath)
	if err != nil {
		if !errors.Is(ctx.Err(), context.Canceled) { // a quit is not news; a timeout is
			out.Printf("· E2EE unavailable: %v", err)
		}
		return nil
	}
	eng.SetCrypto(cr)
	return cr
}
