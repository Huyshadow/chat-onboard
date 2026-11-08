// Package corehttp is the CS's side of edge ④: it POSTs a client's request to a core and decodes
// the answer. It owns the HTTP client, the per-core circuit breakers, the call timeout and the
// failover loop; the policies it applies (core order, retry budget) live in cs/application/session.
package corehttp

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/cs/application/session"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/breaker"
	"github.com/huydang/backend/internal/platform/httpx"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/platform/observability/trace"
)

// Config wires a Client. Cores is the list of core base URLs to round-robin over.
type Config struct {
	Cores []string

	// CallTimeout bounds one CS → core call (0 means 5s), and BreakerCooldown how long a core
	// that stopped answering is skipped before one probe (0 means breaker.DefaultCooldown).
	CallTimeout     time.Duration
	BreakerCooldown time.Duration

	// AuthSecret (ZL-M7 A9): when set, every core call is signed so the core can tell it came from
	// a CS. nil keeps the trusting demo.
	AuthSecret []byte

	// HTTP replaces the default client (httpx.NewClient(CallTimeout)); tests use it to stand in
	// for the network.
	HTTP *http.Client
}

// Client calls the cores.
type Client struct {
	cfg      Config
	http     *http.Client
	breakers *breaker.Set         // one per core URL (ZL-M6 WP5)
	retries  *session.RetryBudget // caps failover retries at ~10% of calls (ZL-M7 A14)
	order    *session.CoreOrder
}

// New builds a Client.
func New(cfg Config) *Client {
	if cfg.CallTimeout <= 0 {
		cfg.CallTimeout = 5 * time.Second
	}
	if cfg.BreakerCooldown <= 0 {
		cfg.BreakerCooldown = breaker.DefaultCooldown
	}
	hc := cfg.HTTP
	if hc == nil {
		hc = httpx.NewClient(cfg.CallTimeout)
	}
	return &Client{cfg: cfg, http: hc,
		breakers: breaker.NewSet(breaker.DefaultThreshold, cfg.BreakerCooldown, time.Now),
		retries:  session.NewRetryBudget(session.DefaultRetryRatio, session.RetryBudgetMax),
		order:    session.NewCoreOrder(cfg.Cores)}
}

// CallError carries the core's error code (forbidden, bad_request, retry, out_of_order, and the final not_allowed) and,
// for out_of_order, the dev_seq the core expects, back to relay.
type CallError struct {
	Code   string
	Expect int64
}

// Error makes CallError an error.
func (e *CallError) Error() string { return "core: " + e.Code }

// Call POSTs to a core, trying each core once starting from a rotating index (edge ④).
//
// Retrying a SEND on another core is safe ONLY because of dedupe: if core A committed the
// message and then died before answering, core B will find (device, client_msg_id) and
// return the original ACK. Without durable dedupe, this innocent-looking retry loop would
// create duplicate messages every time a core crashed.
//
// 4xx answers are final (retrying a forbidden request elsewhere won't help); 5xx and
// network errors move on to the next core.
//
// Each core has a circuit breaker (ZL-M6 WP5): a core that stopped answering is skipped without
// waiting for its timeout, then probed once per cooldown. If every core is skipped, the client
// gets "retry" at once, which beats making it wait 5s for an answer that won't come.
func (c *Client) Call(ctx context.Context, user, device, path string, in, out any) error {
	payload, err := json.Marshal(in)
	if err != nil {
		return err
	}
	var last error = &CallError{Code: proto.CodeRetry}
	c.retries.Deposit()
	attempts := 0
	for _, base := range c.order.Next() {
		br := c.breakers.For(base)
		if !br.Allow() {
			metrics.BreakerOpen.Add(1)
			continue
		}
		if attempts > 0 && !c.retries.Withdraw() {
			metrics.RetryBudgetExhausted.Add(1)
			return last
		}
		attempts++
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+path, bytes.NewReader(payload))
		if err != nil {
			return err
		}
		req.Header.Set(proto.HeaderUser, user)
		req.Header.Set(proto.HeaderDevice, device)
		if tp := trace.From(ctx); tp != "" {
			req.Header.Set(trace.Header, tp)
		}
		if c.cfg.AuthSecret != nil {
			auth.SignRequest(c.cfg.AuthSecret, req, time.Now())
		}
		resp, err := c.http.Do(req)
		if err != nil {
			if ctx.Err() == nil {
				br.Failure()
			}
			last = err
			continue
		}
		br.Success()
		err = decodeResponse(resp, out)
		resp.Body.Close()
		if resp.StatusCode >= 500 {
			last = err
			continue
		}
		return err
	}
	return last
}

// decodeResponse reads a core answer: on 2xx into out (if any), otherwise into a CallError.
func decodeResponse(resp *http.Response, out any) error {
	if resp.StatusCode >= 300 {
		var e proto.ErrorMsg
		json.NewDecoder(resp.Body).Decode(&e)
		if e.Code == "" {
			e.Code = proto.CodeRetry
		}
		return &CallError{Code: e.Code, Expect: e.Expect}
	}
	if out == nil || resp.StatusCode == http.StatusNoContent {
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(out)
}
