package chat

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/breaker"
	"github.com/huydang/backend/internal/platform/httpx"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/platform/observability/trace"
)

var _ appchat.Forwarder = (*Forwarder)(nil)

// Forwarder implements appchat.Forwarder over an HTTP client and one breaker per owner core.
type Forwarder struct {
	node     string
	secret   []byte
	client   *http.Client
	breakers *breaker.Set // one per owner core address (ZL-M6 WP5)
}

// forwardTimeout bounds a forward to the owner core. It is shorter than the CS's 5s call
// timeout so that, against a hung owner, this core's breaker sees the failure before the CS
// abandons the whole request (ZL-M6 review).
const forwardTimeout = 3 * time.Second

// NewForwarder builds the forwarder of core node. The HTTP client's short timeout keeps one dead
// peer from tying up requests (the CS will retry another core). It runs on the process-wide
// transport, so forwards reuse connections (ZL-M6). A non-nil secret re-signs every forward.
func NewForwarder(node string, secret []byte) *Forwarder {
	return &Forwarder{node: node, secret: secret, client: httpx.NewClient(forwardTimeout),
		breakers: breaker.NewSet(breaker.DefaultThreshold, breaker.DefaultCooldown, time.Now)}
}

// SendBatch sends the SEND_BATCH to the owner core and relays its answer. The identity headers go
// along unchanged, plus a marker so the owner never forwards a second time.
//
// The owner's breaker (ZL-M6 WP5) turns a frozen owner into an immediate "retry" instead of a
// 5s wait per request; its lease expires within LeaseTTL anyway, and then a live core takes the
// partition over.
func (f *Forwarder) SendBatch(ctx context.Context, owner conversation.Owner, cmd appchat.SendBatchCommand) (appchat.SendBatchResult, error) {
	user, device := cmd.Caller.User, cmd.Caller.Device
	in := proto.SendBatchMsg{ConvID: cmd.ConvID, Items: itemsToContract(cmd.Items)}
	br := f.breakers.For(owner.Addr)
	if !br.Allow() {
		metrics.BreakerOpen.Add(1)
		return appchat.SendBatchResult{}, errRetry
	}
	body, _ := json.Marshal(in)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, owner.Addr+"/send_batch", bytes.NewReader(body))
	if err != nil {
		return appchat.SendBatchResult{}, err
	}
	req.Header.Set(HeaderUser, user)
	req.Header.Set(HeaderDevice, device)
	req.Header.Set(HeaderForwarded, f.node)
	req.Header.Set(trace.Header, trace.Child(trace.From(ctx)))
	slog.Debug("forwarding", "trace", trace.ID(trace.From(ctx)), "owner", owner.Node, "conv", in.ConvID)
	if f.secret != nil {
		auth.SignRequest(f.secret, req, time.Now())
	}
	resp, err := f.client.Do(req)
	if err != nil {
		// Counted even when the request's context ended first: the CS gives up after its own
		// timeout, usually before ours, precisely because this owner is hanging.
		br.Failure()
		return appchat.SendBatchResult{}, errRetry
	}
	br.Success()
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusBadRequest:
		return appchat.SendBatchResult{}, errBadRequest
	case resp.StatusCode != http.StatusOK:
		return appchat.SendBatchResult{}, errRetry
	}
	var ack proto.AckBatchMsg
	if err := json.NewDecoder(resp.Body).Decode(&ack); err != nil || ack.Status != "" {
		return appchat.SendBatchResult{}, errRetry // the owner's "retry": nothing was saved there
	}
	return ackBatchToDomain(ack), nil
}
