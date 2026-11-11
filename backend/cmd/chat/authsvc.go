package main

import (
	"context"
	"errors"
	"flag"
	"log/slog"
	"net/http"
	"time"

	"github.com/huydang/backend/internal/core/adapters/authsvc"
	"github.com/huydang/backend/internal/core/adapters/http/directory"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	coreredis "github.com/huydang/backend/internal/core/adapters/redis"
)

// runAuth is `chat auth --listen 127.0.0.1:8100`: the login service (spec section 1). It refuses
// to start without CHAT_AUTH_SECRET, unlike the other roles, which treat an empty secret as the
// trusting demo mode: a login service with no signing key would mint tokens anyone can forge.
//
// Shutdown: on SIGTERM /readyz starts failing and the server keeps answering for --drain-delay,
// then stops accepting and waits (5 s at most) for in-flight requests. The hourly cleanup
// goroutine is tied to the process context, so it ends with the server.
func runAuth(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("auth", flag.ExitOnError)
	listen := fs.String("listen", "127.0.0.1:8100", "HTTP listen address (loopback by default)")
	drainDelay := fs.Duration("drain-delay", defaultDrainDelay, "after SIGTERM, fail /readyz and keep serving this long before shutting down")
	fs.Parse(args)
	secret := authSecret()
	if secret == nil {
		return errors.New("CHAT_AUTH_SECRET is not set: chat auth needs a signing key and will not start without one")
	}
	ctx, draining := drainAfter(ctx, *drainDelay)
	// Cancelled on every return, so a failed ListenAndServe (port taken) also stops cleanup and
	// the shutdown goroutine instead of leaving them waiting for a signal.
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	setLogger("auth", "auth")

	st, err := postgres.Open(ctx, pgURL())
	if err != nil {
		return err
	}
	defer st.Close()
	rdb, err := redisClient()
	if err != nil {
		return err
	}
	defer rdb.Close()

	svc := authsvc.New(authsvc.Config{Store: st, Redis: rdb, Secret: secret})
	cleanupDone := make(chan struct{})
	go func() {
		defer close(cleanupDone)
		svc.Cleanup(ctx)
	}()

	mux := http.NewServeMux()
	mux.Handle("/auth/", svc.Handler())
	// "New chat": people search, create conversation and the titled list, and who is online among the people the
	// caller chats with, on the same listener and token.
	dir := directory.New(directory.Config{Store: st, Secret: secret, Presence: coreredis.NewPresence(rdb)})
	mux.Handle("/users/", dir)
	mux.Handle("/conversations", dir)
	mux.Handle("/presence", dir)
	addOps(mux, map[string]check{
		"postgres": st.Ping,
		"redis":    func(c context.Context) error { return rdb.Ping(c).Err() },
		"draining": draining,
	})
	srv := newServer(*listen, mux)
	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		srv.Shutdown(sctx)
	}()
	slog.Info("auth listening", "addr", *listen)
	if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	<-shutdownDone
	<-cleanupDone
	slog.Info("auth stopped")
	return nil
}
