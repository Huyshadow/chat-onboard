package router

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// offTTL is how long a core trusts "this conversation is NOT end-to-end encrypted" before asking
// Postgres again. "Encrypted" is cached forever because it can't be undone (store.EnableE2EE);
// "not encrypted" can turn into "encrypted" at any moment, so for up to offTTL after a switch a
// core may still accept a plaintext SEND. Clients that switched never send plaintext anyway; this
// only bounds how long an old client can, and since_seq tells every client where the line is.
const offTTL = 2 * time.Second

// e2eeModes caches each conversation's mode for modeAllows, so a plain conversation's SEND costs
// one extra query per offTTL, not one per message.
type e2eeModes struct {
	mu  sync.Mutex
	on  map[int64]bool
	off map[int64]time.Time // conv → when "off" was last read
}

// isE2EE answers from the cache or Postgres.
func (rt *Router) isE2EE(ctx context.Context, conv int64) (bool, error) {
	rt.modes.mu.Lock()
	on, at := rt.modes.on[conv], rt.modes.off[conv]
	rt.modes.mu.Unlock()
	if on {
		return true, nil
	}
	if !at.IsZero() && time.Since(at) < offTTL {
		return false, nil
	}
	_, on, err := rt.cfg.Store.E2EESince(ctx, conv)
	if err != nil {
		return false, err
	}
	rt.modes.mu.Lock()
	if on {
		rt.modes.on[conv] = true
		delete(rt.modes.off, conv)
	} else {
		rt.modes.off[conv] = time.Now()
	}
	rt.modes.mu.Unlock()
	return on, nil
}

// modeAllows enforces "an E2EE conversation takes only sealed messages" (ZL-M7 A10). A plaintext
// message there is refused with 400 bad_request + ref: final for the client (it marks that one
// message failed), and an existing code, so it may reach a v1 socket (DeskFlow) unchanged.
// Recalls carry no content and pass. ok=false means the answer was already written.
func (rt *Router) modeAllows(w http.ResponseWriter, ctx context.Context, in proto.SendMsg) bool {
	if in.Kind != "" || len(in.Sealed) > 0 {
		return true
	}
	on, err := rt.isE2EE(ctx, in.ConvID)
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, in.ClientMsgID)
		return false
	}
	if on {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, in.ClientMsgID)
		return false
	}
	return true
}
