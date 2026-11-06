// Package trace carries one request's identity across processes (ZL-M7 A19, handbook ch15
// "metrics for trends, logs for detail, traces for causality; IDs in logs, not metric labels").
// It is the W3C Trace Context header, without a tracing backend: a SEND gets a traceparent at
// the CS, every hop logs it, and the fan-out envelope carries it to the CS that delivers.
//
//	grep <trace-id> .run/*.log     (with CHAT_LOG=debug)
//
// shows one message's whole path: cs-1 got the SEND → core-2 forwarded it → core-1 appended
// seq 7 → cs-2 delivered it to bob. That is the causality a metric can't give, and the reason a
// trace id belongs in logs and headers, never in a metric label (one series per request).
package trace

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"strings"
)

// Header is the W3C Trace Context header name.
const Header = "traceparent"

// New starts a trace: "00-<32 hex trace id>-<16 hex span id>-01".
func New() string { return "00-" + random(16) + "-" + random(8) + "-01" }

// random is n random bytes in hex.
func random(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// ID returns the trace id of a traceparent, or "" if tp isn't one.
func ID(tp string) string {
	parts := strings.Split(tp, "-")
	if len(parts) != 4 || len(parts[1]) != 32 || len(parts[2]) != 16 {
		return ""
	}
	if _, err := hex.DecodeString(parts[1] + parts[2]); err != nil {
		return ""
	}
	return parts[1]
}

// Child continues tp's trace with a new span (one per hop). An invalid tp starts a new trace,
// so a caller without a header still gets traced from here on.
func Child(tp string) string {
	id := ID(tp)
	if id == "" {
		return New()
	}
	return "00-" + id + "-" + random(8) + "-01"
}

type ctxKey struct{}

// With returns ctx carrying tp.
func With(ctx context.Context, tp string) context.Context {
	return context.WithValue(ctx, ctxKey{}, tp)
}

// From returns the traceparent ctx carries, or "".
func From(ctx context.Context) string {
	tp, _ := ctx.Value(ctxKey{}).(string)
	return tp
}
