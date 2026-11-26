package tcp

import (
	"encoding/json"

	"github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
)

// onFrame handles every server → client frame by turning it into an application event.
func (c *Conn) onFrame(typ proto.Type, body []byte) {
	switch typ {
	case proto.Ack:
		var a proto.AckMsg
		json.Unmarshal(body, &a)
		c.h.Handle(application.Accepted{ClientMsgID: a.ClientMsgID, ServerMsgID: a.ServerMsgID, ConvID: a.ConvID, Seq: a.ServerID, TS: a.TS})
	case proto.Deliver:
		var m proto.Message
		json.Unmarshal(body, &m)
		c.h.Handle(application.Delivered{Message: toMessage(m)})
	case proto.Receipt:
		var rc proto.ReceiptMsg
		json.Unmarshal(body, &rc)
		c.h.Handle(application.ReceiptEvent{Receipt: toReceipt(rc)})
	case proto.SyncResult:
		var r proto.SyncResultMsg
		json.Unmarshal(body, &r)
		ev := application.SyncResult{ConvID: r.ConvID, FromSeq: r.FromSeq, More: r.More}
		for _, m := range r.Messages {
			ev.Messages = append(ev.Messages, toMessage(m))
		}
		for _, rc := range r.Receipts {
			ev.Receipts = append(ev.Receipts, toReceipt(rc))
		}
		c.h.Handle(ev)
	case proto.InboxResult:
		var r proto.InboxResultMsg
		json.Unmarshal(body, &r)
		ev := application.InboxResult{}
		for _, it := range r.Items {
			ev.Items = append(ev.Items, chat.InboxItem{ConvID: it.ConvID, LastSeq: it.LastSeq, ReadSeq: it.ReadSeq, Unread: it.Unread})
		}
		c.h.Handle(ev)
	case proto.Error:
		var e proto.ErrorMsg
		json.Unmarshal(body, &e)
		if e.Ref == "" {
			c.h.Handle(application.SyncFailed{Code: e.Code, Message: e.Message, ConvID: e.ConvID})
			return
		}
		c.h.Handle(application.SendFailed{Ref: e.Ref, Code: e.Code, Message: e.Message, Expect: e.Expect, RetryAfterMs: e.RetryAfterMs})
	}
}

// Send writes one SEND.
func (c *Conn) Send(m application.PendingMessage) error { return c.write(proto.Send, toSendMsg(m)) }

// SendBatch writes the SENDs in order and stops at the first failure: the socket is gone and the
// reconnect resends the saved outbox.
func (c *Conn) SendBatch(_ int64, ms []application.PendingMessage) error {
	for _, m := range ms {
		if err := c.Send(m); err != nil {
			return err
		}
	}
	return nil
}

// Sync writes SYNC(from).
func (c *Conn) Sync(conv, from int64) error {
	return c.write(proto.Sync, proto.SyncMsg{ConvID: conv, FromSeq: from})
}

// Delivered writes DELIVERED: this device has stored conv up to upTo.
func (c *Conn) Delivered(conv, upTo int64) error {
	return c.write(proto.Delivered, proto.DeliveredMsg{ConvID: conv, UpToSeq: upTo})
}

// Read writes READ: this user has read conv up to upTo.
func (c *Conn) Read(conv, upTo int64) error {
	return c.write(proto.Read, proto.ReadMsg{ConvID: conv, UpToSeq: upTo})
}

// Inbox writes INBOX.
func (c *Conn) Inbox() error { return c.write(proto.Inbox, struct{}{}) }

func toSendMsg(m application.PendingMessage) proto.SendMsg {
	out := proto.SendMsg{ConvID: m.ConvID, ClientMsgID: m.ClientMsgID, Body: m.Body, DevSeq: m.DevSeq, Inc: m.Inc,
		Kind: m.Kind, RefSeq: m.RefSeq, Sealed: m.Sealed}
	if a := m.Attachment; a != nil {
		out.Attachment = &proto.Attachment{MediaID: a.MediaID, Name: a.Name, Size: a.Size, Mime: a.Mime, SHA256: a.SHA256}
	}
	return out
}

func toMessage(m proto.Message) chat.Message {
	out := chat.Message{ConvID: m.ConvID, ServerID: m.ServerID, ServerMsgID: m.ServerMsgID, Sender: m.Sender, SenderDevice: m.SenderDevice,
		Body: m.Body, TS: m.TS, Kind: m.Kind, RefSeq: m.RefSeq, Recalled: m.Recalled, Sealed: m.Sealed}
	if a := m.Attachment; a != nil {
		out.Attachment = &chat.Attachment{MediaID: a.MediaID, Name: a.Name, Size: a.Size, Mime: a.Mime, SHA256: a.SHA256}
	}
	return out
}

func toReceipt(rc proto.ReceiptMsg) chat.ReceiptState {
	return chat.ReceiptState{ConvID: rc.ConvID, User: rc.User, DeliveredSeq: rc.DeliveredSeq, ReadSeq: rc.ReadSeq}
}
