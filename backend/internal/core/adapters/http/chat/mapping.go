package chat

import (
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/queue"
	"github.com/huydang/backend/internal/domain/reaction"
)

// MessageToDomain maps a wire message to the domain one (the CLI's side).
func MessageToDomain(m proto.Message) chat.Message {
	return chat.Message{ConvID: m.ConvID, ServerID: m.ServerID, ClientMsgID: m.ClientMsgID, Sender: m.Sender,
		SenderDevice: m.SenderDevice, Body: m.Body, TS: m.TS, Attachment: attachmentToDomain(m.Attachment),
		Kind: m.Kind, RefServerID: m.RefServerID, Recalled: m.Recalled, Sealed: m.Sealed,
		Reactions: reactionsToDomain(m.Reactions), ReactionRevision: m.ReactionRevision}
}

// MessageToContract maps a domain message to the wire.
func MessageToContract(m chat.Message) proto.Message {
	return proto.Message{ConvID: m.ConvID, ServerID: m.ServerID, ClientMsgID: m.ClientMsgID, Sender: m.Sender,
		SenderDevice: m.SenderDevice, Body: m.Body, TS: m.TS, Attachment: attachmentToContract(m.Attachment),
		Kind: m.Kind, RefServerID: m.RefServerID, Recalled: m.Recalled, Sealed: m.Sealed,
		Reactions: reactionsToContract(m.Reactions), ReactionRevision: m.ReactionRevision}
}

// OutgoingToDomain maps one message of a SEND_BATCH for conv to a NewMessage (sender unset: the
// use case fills it in from the authenticated caller).
func OutgoingToDomain(conv int64, m proto.OutgoingMsg) chat.NewMessage {
	return chat.NewMessage{ConvID: conv, ClientMsgID: m.ClientMsgID, Body: m.Body,
		Attachment: attachmentToDomain(m.Attachment), Kind: m.Kind, RefServerID: m.RefServerID, Sealed: m.Sealed}
}

// OutgoingToContract maps a NewMessage to its line of a SEND_BATCH (the CLI's side).
func OutgoingToContract(m chat.NewMessage) proto.OutgoingMsg {
	return proto.OutgoingMsg{ClientMsgID: m.ClientMsgID, Body: m.Body, Attachment: attachmentToContract(m.Attachment),
		Kind: m.Kind, RefServerID: m.RefServerID, Sealed: m.Sealed}
}

// EntryToContract maps a queue entry, with the message or reaction change it carries.
func EntryToContract(e queue.Entry) proto.QueueEntry {
	out := proto.QueueEntry{ActionID: e.ActionID, Kind: e.Kind, ConvID: e.ConvID, ServerID: e.ServerID, Rev: e.Rev}
	if e.Msg != nil {
		m := MessageToContract(*e.Msg)
		out.Msg = &m
	}
	if e.React != nil {
		out.React = &proto.ReactChangeMsg{User: e.React.User, Device: e.React.Device, ReactKey: e.React.ReactKey,
			Op: e.React.Op, Count: e.React.Count, ClientReactID: e.React.ClientReactID}
	}
	return out
}

// EntriesToContract maps a page of queue entries.
func EntriesToContract(in []queue.Entry) []proto.QueueEntry {
	out := make([]proto.QueueEntry, len(in))
	for i, e := range in {
		out[i] = EntryToContract(e)
	}
	return out
}

// EntryToDomain maps a wire queue entry back (the CLI's side).
func EntryToDomain(e proto.QueueEntry) queue.Entry {
	out := queue.Entry{ActionID: e.ActionID, Kind: e.Kind, ConvID: e.ConvID, ServerID: e.ServerID, Rev: e.Rev}
	if e.Msg != nil {
		m := MessageToDomain(*e.Msg)
		out.Msg = &m
	}
	if e.React != nil {
		out.React = &reaction.Change{ConvID: e.ConvID, ServerID: e.ServerID, Rev: e.Rev, User: e.React.User,
			Device: e.React.Device, ReactKey: e.React.ReactKey, Op: e.React.Op, Count: e.React.Count,
			ClientReactID: e.React.ClientReactID}
	}
	return out
}

// InboxItemsToContract maps sidebar rows to the wire.
func InboxItemsToContract(in []chat.InboxItem) []proto.InboxItem {
	out := make([]proto.InboxItem, len(in))
	for i, x := range in {
		out[i] = proto.InboxItem{ConvID: x.ConvID, LastServerID: x.LastServerID, ReadID: x.ReadID, Unread: x.Unread}
	}
	return out
}

// InboxItemsToDomain maps wire sidebar rows back (the CLI's side).
func InboxItemsToDomain(in []proto.InboxItem) []chat.InboxItem {
	out := make([]chat.InboxItem, len(in))
	for i, x := range in {
		out[i] = chat.InboxItem{ConvID: x.ConvID, LastServerID: x.LastServerID, ReadID: x.ReadID, Unread: x.Unread}
	}
	return out
}

// ReceiptToContract maps one member's cursors to the wire.
func ReceiptToContract(r chat.ReceiptState) proto.ReceiptMsg {
	return proto.ReceiptMsg{ConvID: r.ConvID, User: r.User, DeliveredID: r.DeliveredID, ReadID: r.ReadID}
}

// ReceiptToDomain maps a wire receipt back.
func ReceiptToDomain(r proto.ReceiptMsg) chat.ReceiptState {
	return chat.ReceiptState{ConvID: r.ConvID, User: r.User, DeliveredID: r.DeliveredID, ReadID: r.ReadID}
}

// ReceiptsToContract maps a receipt snapshot.
func ReceiptsToContract(in []chat.ReceiptState) []proto.ReceiptMsg {
	if len(in) == 0 {
		return nil
	}
	out := make([]proto.ReceiptMsg, len(in))
	for i, r := range in {
		out[i] = ReceiptToContract(r)
	}
	return out
}

// ReceiptsToDomain maps a wire receipt snapshot back.
func ReceiptsToDomain(in []proto.ReceiptMsg) []chat.ReceiptState {
	out := make([]chat.ReceiptState, len(in))
	for i, r := range in {
		out[i] = ReceiptToDomain(r)
	}
	return out
}

func attachmentToDomain(a *proto.Attachment) *chat.Attachment {
	if a == nil {
		return nil
	}
	return &chat.Attachment{MediaID: a.MediaID, Name: a.Name, Size: a.Size, Mime: a.Mime, SHA256: a.SHA256}
}

func attachmentToContract(a *chat.Attachment) *proto.Attachment {
	if a == nil {
		return nil
	}
	return &proto.Attachment{MediaID: a.MediaID, Name: a.Name, Size: a.Size, Mime: a.Mime, SHA256: a.SHA256}
}

func reactionsToDomain(in []proto.MessageReactMsg) []chat.Reaction {
	if len(in) == 0 {
		return nil
	}
	out := make([]chat.Reaction, len(in))
	for i, r := range in {
		out[i] = chat.Reaction{User: r.User, ReactKey: r.ReactKey, Count: r.Count}
	}
	return out
}

func reactionsToContract(in []chat.Reaction) []proto.MessageReactMsg {
	if len(in) == 0 {
		return nil
	}
	out := make([]proto.MessageReactMsg, len(in))
	for i, r := range in {
		out[i] = proto.MessageReactMsg{User: r.User, ReactKey: r.ReactKey, Count: r.Count}
	}
	return out
}
