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
	case proto.AckBatch:
		var a proto.AckBatchMsg
		json.Unmarshal(body, &a)
		ev := application.AckBatch{ConvID: a.ConvID, Status: a.Status, RetryAfterMs: a.RetryAfterMs, Items: make([]application.AckItem, len(a.Items))}
		for i, it := range a.Items {
			ev.Items[i] = application.AckItem{ClientMsgID: it.ClientMsgID, Status: it.Status, Code: it.Code, ServerMsgID: it.ServerMsgID,
				ServerID: it.ServerID, TS: it.TS, Pts: it.Pts, PtsCount: it.PtsCount}
		}
		c.h.Handle(ev)
	case proto.MsgBatch:
		var b proto.MsgBatchMsg
		json.Unmarshal(body, &b)
		ev := application.Pushed{Updates: make([]chat.Update, len(b.Updates))}
		for i, u := range b.Updates {
			ev.Updates[i] = toUpdate(u)
		}
		c.h.Handle(ev)
	case proto.SyncNeeded:
		var s proto.SyncNeededMsg
		json.Unmarshal(body, &s)
		c.h.Handle(application.SyncNeeded{Pts: s.Pts})
	case proto.ReadAck:
		var a proto.ReadAckMsg
		json.Unmarshal(body, &a)
		c.h.Handle(application.ReadAcked{ConvID: a.ConvID, UpTo: a.UpTo, Pts: a.Pts, PtsCount: a.PtsCount})
	case proto.Receipt:
		var rc proto.ReceiptMsg
		json.Unmarshal(body, &rc)
		c.h.Handle(application.ReceiptEvent{Receipt: toReceipt(rc)})
	case proto.Error:
		var e proto.ErrorMsg
		json.Unmarshal(body, &e)
		c.h.Handle(application.RequestFailed{Code: e.Code, Message: e.Message, ConvID: e.ConvID})
	}
}

// SendBatch writes one SEND_BATCH of conv's messages, in order. On an error the socket is gone and
// the reconnect resends the saved outbox.
func (c *Conn) SendBatch(conv int64, ms []application.PendingMessage) error {
	in := proto.SendBatchMsg{ConvID: conv, Items: make([]proto.SendItem, len(ms))}
	for i, m := range ms {
		in.Items[i] = ToSendItem(m)
	}
	return c.write(proto.SendBatch, in)
}

// Delivered writes DELIVERED: this device has stored conv up to upTo.
func (c *Conn) Delivered(conv, upTo int64) error {
	return c.write(proto.Delivered, proto.DeliveredMsg{Items: []proto.DeliveredItem{{ConvID: conv, UpTo: upTo}}})
}

// Read writes READ: this user has read conv up to upTo.
func (c *Conn) Read(conv, upTo int64) error {
	return c.write(proto.Read, proto.ReadMsg{ConvID: conv, UpTo: upTo})
}

// ToSendItem is m as a SEND_BATCH item.
func ToSendItem(m application.PendingMessage) proto.SendItem {
	out := proto.SendItem{ClientMsgID: m.ClientMsgID, Body: m.Body, Kind: m.Kind, RefSeq: m.RefSeq, Sealed: m.Sealed}
	if a := m.Attachment; a != nil {
		out.Attachment = &proto.Attachment{MediaID: a.MediaID, Name: a.Name, Size: a.Size, Mime: a.Mime, SHA256: a.SHA256}
	}
	return out
}

func toMessage(m proto.Message) chat.Message {
	out := chat.Message{ConvID: m.ConvID, ServerID: m.ServerID, ServerMsgID: m.ServerMsgID, Sender: m.Sender, SenderDevice: m.SenderDevice,
		ClientMsgID: m.ClientMsgID, Body: m.Body, TS: m.TS, Kind: m.Kind, RefSeq: m.RefSeq, Recalled: m.Recalled, Sealed: m.Sealed}
	if a := m.Attachment; a != nil {
		out.Attachment = &chat.Attachment{MediaID: a.MediaID, Name: a.Name, Size: a.Size, Mime: a.Mime, SHA256: a.SHA256}
	}
	return out
}

func toUpdate(u proto.Update) chat.Update {
	out := chat.Update{Pts: u.Pts, PtsCount: u.PtsCount, Kind: u.Kind, ConvID: u.ConvID, ServerID: u.ServerID}
	if u.Message != nil {
		m := toMessage(*u.Message)
		out.Message = &m
	}
	if u.Conv != nil {
		out.Conv = &chat.ConvInfo{ConvID: u.Conv.ConvID, Kind: u.Conv.Kind, Title: u.Conv.Title, Members: u.Conv.Members}
	}
	return out
}

func toReceipt(rc proto.ReceiptMsg) chat.ReceiptState {
	return chat.ReceiptState{ConvID: rc.ConvID, User: rc.User, DeliveredID: rc.DeliveredID, ReadID: rc.ReadID, ReadAt: rc.ReadAt}
}
