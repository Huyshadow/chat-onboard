package router

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/fanout"
	"github.com/huydang/backend/internal/inbox"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/platform/observability/trace"
	"github.com/huydang/backend/internal/store"
)

// routerAttachments adapts the legacy store's attachment check to appchat.Attachments: the store
// speaks wire types and its own "unusable" error; the use case speaks domain ones.
type routerAttachments struct{ st *store.Store }

func (a routerAttachments) AttachmentFor(ctx context.Context, user string, claim chat.Attachment) (chat.Attachment, error) {
	out, err := a.st.AttachmentFor(ctx, user, proto.Attachment{MediaID: claim.MediaID, Name: claim.Name,
		Size: claim.Size, Mime: claim.Mime, SHA256: claim.SHA256})
	if errors.Is(err, store.ErrMediaUnusable) {
		return chat.Attachment{}, appchat.ErrAttachmentUnusable
	}
	if err != nil {
		return chat.Attachment{}, err
	}
	return chat.Attachment{MediaID: out.MediaID, Name: out.Name, Size: out.Size, Mime: out.Mime, SHA256: out.SHA256}, nil
}

// routerScheduler adapts the router's bulkheaded fan-out to appchat.DeliveryScheduler.
type routerScheduler struct{ rt *Router }

// Schedule starts delivery on a context detached from the request (see startFanout).
func (s routerScheduler) Schedule(ctx context.Context, m chat.Message) {
	msg := httpchat.MessageToContract(m)
	slog.Debug("appended", "trace", trace.ID(trace.From(ctx)), "conv", msg.ConvID, "seq", msg.Seq)
	s.rt.startFanout(trace.From(ctx), msg)
}

// routerForwarder implements appchat.Forwarder over the router's HTTP client and breakers.
type routerForwarder struct{ rt *Router }

// Send sends the SEND to the owner core and relays its answer. The identity headers go
// along unchanged, plus a marker so the owner never forwards a second time.
//
// The owner's breaker (ZL-M6 WP5) turns a frozen owner into an immediate "retry" instead of a
// 5s wait per request; its lease expires within LeaseTTL anyway, and then a live core takes the
// partition over.
func (f routerForwarder) Send(ctx context.Context, owner conversation.Owner, cmd appchat.SendCommand) (appchat.SendResult, error) {
	rt := f.rt
	user, device := cmd.Caller.User, cmd.Caller.Device
	in := httpchat.SendToContract(cmd.Message)
	br := rt.breakers.For(owner.Addr)
	if !br.Allow() {
		metrics.BreakerOpen.Add(1)
		return appchat.SendResult{}, errRetry
	}
	body, _ := json.Marshal(in)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, owner.Addr+"/send", bytes.NewReader(body))
	if err != nil {
		return appchat.SendResult{}, err
	}
	req.Header.Set(HeaderUser, user)
	req.Header.Set(HeaderDevice, device)
	req.Header.Set(HeaderForwarded, rt.cfg.Node)
	req.Header.Set(trace.Header, trace.Child(trace.From(ctx)))
	slog.Debug("forwarding", "trace", trace.ID(trace.From(ctx)), "owner", owner.Node, "conv", in.ConvID)
	if rt.cfg.AuthSecret != nil {
		auth.SignRequest(rt.cfg.AuthSecret, req, time.Now())
	}
	resp, err := rt.client.Do(req)
	if err != nil {
		// Counted even when the request's context ended first: the CS gives up after its own
		// timeout, usually before ours, precisely because this owner is hanging.
		br.Failure()
		return appchat.SendResult{}, errRetry
	}
	br.Success()
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		var e proto.ErrorMsg
		json.NewDecoder(resp.Body).Decode(&e)
		return appchat.SendResult{}, errorFromOwner(resp.StatusCode, e)
	}
	var ack proto.AckMsg
	if err := json.NewDecoder(resp.Body).Decode(&ack); err != nil {
		return appchat.SendResult{}, errRetry
	}
	return appchat.SendResult{ClientMsgID: ack.ClientMsgID, ServerMsgID: ack.ServerMsgID,
		ConvID: ack.ConvID, Seq: ack.Seq, TS: ack.TS}, nil
}

// routerInbox adapts the legacy Redis inbox, which speaks wire types, to appchat.InboxReader.
type routerInbox struct{ ib *inbox.Inbox }

func (i routerInbox) List(ctx context.Context, user string, limit int) ([]chat.InboxItem, error) {
	items, err := i.ib.List(ctx, user, limit)
	return httpchat.InboxItemsToDomain(items), err
}

func (i routerInbox) Receipts(ctx context.Context, conv int64) ([]chat.ReceiptState, error) {
	rcpts, err := i.ib.Receipts(ctx, conv)
	return httpchat.ReceiptsToDomain(rcpts), err
}

// MoveReceipts and MarkRead make routerInbox the appchat.Cursors adapter too, until R5 moves the
// inbox itself.
func (i routerInbox) MoveReceipts(ctx context.Context, user string, conv, delivered, read int64) (appchat.CursorMove, error) {
	mv, err := i.ib.MoveReceipts(ctx, user, conv, delivered, read)
	return appchat.CursorMove(mv), err
}

func (i routerInbox) MarkRead(ctx context.Context, user string, convID, seq int64) error {
	return i.ib.MarkRead(ctx, user, convID, seq)
}

// routerReceipts adapts the fan-out's receipt publish to appchat.ReceiptPublisher.
type routerReceipts struct{ f *fanout.Fanout }

func (p routerReceipts) DeliverReceipt(ctx context.Context, rc chat.ReceiptState, users []string) error {
	return p.f.DeliverReceipt(ctx, httpchat.ReceiptToContract(rc), users)
}

// routerReceiptRunner puts receipt jobs in the router's receipt bulkhead.
type routerReceiptRunner struct{ rt *Router }

func (r routerReceiptRunner) Run(job func(ctx context.Context)) bool { return r.rt.receiptJob(job) }

// receiptMetrics counts receipt events under the metric names the dashboards know.
type receiptMetrics struct{}

func (receiptMetrics) Shed()       { metrics.ReceiptsShed.Add(1) }
func (receiptMetrics) SenderLoad() { metrics.ReceiptSenderLoads.Add(1) }
