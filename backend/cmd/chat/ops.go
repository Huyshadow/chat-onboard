package main

import (
	"context"
	"errors"
	"expvar"
	"log/slog"
	"net/http"
	"net/http/pprof"
	"sort"
	"sync/atomic"
	"time"

	"github.com/huydang/backend/internal/platform/httpx"
	"github.com/huydang/backend/internal/platform/observability/metrics"
)

// check is one readiness dependency: nil means usable right now.
type check func(ctx context.Context) error

// addOps mounts the operator endpoints on mux (ZL-M6 WP3):
//
//	/healthz        200 while the process runs (liveness: restart me if this fails)
//	/readyz         200 only if every dependency answers within 1s, else 503 + which one failed
//	                (readiness: send me traffic only if this passes)
//	/debug/vars     expvar counters (internal/platform/observability/metrics) as JSON
//	/metrics        the same counters in the Prometheus text format (metrics.Handler), for deploy/observe
//	/debug/pprof/   the Go profiler
//
// Liveness and readiness are separate on purpose: a core whose Redis is down is alive (killing
// it would not help) but not ready (requests would only get "retry").
func addOps(mux *http.ServeMux, checks map[string]check) {
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
	mux.Handle("GET /readyz", readyHandler(checks))
	mux.Handle("GET /debug/vars", expvar.Handler())
	mux.Handle("GET /metrics", metrics.Handler())
	mux.HandleFunc("/debug/pprof/", pprof.Index)
	mux.HandleFunc("/debug/pprof/cmdline", pprof.Cmdline)
	mux.HandleFunc("/debug/pprof/profile", pprof.Profile)
	mux.HandleFunc("/debug/pprof/symbol", pprof.Symbol)
	mux.HandleFunc("/debug/pprof/trace", pprof.Trace)
}

// readyHandler runs every check with a 1s budget and answers {"ok": bool, "<check>": "ok" or
// the error}. The reason is in the body because "503" alone sends an operator guessing.
func readyHandler(checks map[string]check) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), time.Second)
		defer cancel()
		out := map[string]any{}
		ok := true
		names := make([]string, 0, len(checks))
		for name := range checks {
			names = append(names, name)
		}
		sort.Strings(names)
		for _, name := range names {
			if err := checks[name](ctx); err != nil {
				ok = false
				out[name] = err.Error()
			} else {
				out[name] = "ok"
			}
		}
		out["ok"] = ok
		status := http.StatusOK
		if !ok {
			status = http.StatusServiceUnavailable
		}
		httpx.WriteJSON(w, status, out)
	}
}

// errDraining is what /readyz reports from SIGTERM until the process stops serving.
var errDraining = errors.New("draining: shutting down")

// drainAfter splits shutdown into the two phases a load balancer needs (ZL-M7 A2, handbook
// ch02 "between SIGTERM and exit", ch13 graceful shutdown, ch14 preStop):
//
//  1. at SIGTERM (parent done) the returned readiness check starts failing, so /readyz answers
//     503 "draining" and the LB stops routing NEW requests here;
//  2. `delay` later the returned context is cancelled and the real shutdown starts.
//
// Shutting down at step 1 would refuse requests the LB had already routed during the probe
// interval: connection resets on every deploy. Liveness (/healthz) stays 200 throughout, or the
// orchestrator would kill a process that is shutting down correctly.
func drainAfter(parent context.Context, delay time.Duration) (context.Context, check) {
	var draining atomic.Bool
	serve, stop := context.WithCancel(context.Background())
	go func() {
		<-parent.Done()
		draining.Store(true)
		slog.Info("draining: readiness failed, still serving", "for", delay)
		time.Sleep(delay)
		stop()
	}()
	return serve, func(context.Context) error {
		if draining.Load() {
			return errDraining
		}
		return nil
	}
}

// defaultDrainDelay is short because the demo has no load balancer polling /readyz; behind a
// real one it should cover the probe period × failure threshold (Kubernetes: a preStop sleep
// does the same job, and terminationGracePeriodSeconds must exceed delay + drain + release).
const defaultDrainDelay = time.Second
