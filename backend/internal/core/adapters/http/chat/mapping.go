package chat

import (
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
)

func MessageToDomain(m proto.Message) chat.Message {
	var a *chat.Attachment
	if m.Attachment != nil {
		a = &chat.Attachment{MediaID: m.Attachment.MediaID, Name: m.Attachment.Name, Size: m.Attachment.Size, Mime: m.Attachment.Mime, SHA256: m.Attachment.SHA256}
	}
	return chat.Message{ConvID: m.ConvID, ServerID: m.ServerID, ServerMsgID: m.ServerMsgID, Sender: m.Sender, SenderDevice: m.SenderDevice, Body: m.Body, ClientMsgID: m.ClientMsgID, TS: m.TS, Attachment: a, Kind: m.Kind, RefSeq: m.RefSeq, Recalled: m.Recalled, Sealed: m.Sealed, EventSeq: m.EventSeq, Reactions: reactionsToDomain(m.Reactions), ReactionRevision: m.ReactionRevision}
}
func MessageToContract(m chat.Message) proto.Message {
	var a *proto.Attachment
	if m.Attachment != nil {
		a = &proto.Attachment{MediaID: m.Attachment.MediaID, Name: m.Attachment.Name, Size: m.Attachment.Size, Mime: m.Attachment.Mime, SHA256: m.Attachment.SHA256}
	}
	return proto.Message{ConvID: m.ConvID, ServerID: m.ServerID, ServerMsgID: m.ServerMsgID, Sender: m.Sender, SenderDevice: m.SenderDevice, Body: m.Body, ClientMsgID: m.ClientMsgID, TS: m.TS, Attachment: a, Kind: m.Kind, RefSeq: m.RefSeq, Recalled: m.Recalled, Sealed: m.Sealed, EventSeq: m.EventSeq, Reactions: reactionsToContract(m.Reactions), ReactionRevision: m.ReactionRevision}
}
func SendToDomain(m proto.SendMsg) chat.NewMessage {
	var a *chat.Attachment
	if m.Attachment != nil {
		a = &chat.Attachment{MediaID: m.Attachment.MediaID, Name: m.Attachment.Name, Size: m.Attachment.Size, Mime: m.Attachment.Mime, SHA256: m.Attachment.SHA256}
	}
	return chat.NewMessage{ConvID: m.ConvID, ClientMsgID: m.ClientMsgID, Body: m.Body, Attachment: a, Kind: m.Kind, RefSeq: m.RefSeq, Sealed: m.Sealed}
}
func SendToContract(m chat.NewMessage) proto.SendMsg {
	var a *proto.Attachment
	if m.Attachment != nil {
		a = &proto.Attachment{MediaID: m.Attachment.MediaID, Name: m.Attachment.Name, Size: m.Attachment.Size, Mime: m.Attachment.Mime, SHA256: m.Attachment.SHA256}
	}
	return proto.SendMsg{ConvID: m.ConvID, ClientMsgID: m.ClientMsgID, Body: m.Body, Attachment: a, Kind: m.Kind, RefSeq: m.RefSeq, Sealed: m.Sealed}
}

// ReceiptToContract maps one receipt cursor pair.
func ReceiptToContract(r chat.ReceiptState) proto.ReceiptMsg {
	return proto.ReceiptMsg{ConvID: r.ConvID, User: r.User, DeliveredSeq: r.DeliveredSeq, ReadSeq: r.ReadSeq}
}

// ReceiptToDomain is the inverse of ReceiptToContract.
func ReceiptToDomain(r proto.ReceiptMsg) chat.ReceiptState {
	return chat.ReceiptState{ConvID: r.ConvID, User: r.User, DeliveredSeq: r.DeliveredSeq, ReadSeq: r.ReadSeq}
}

// ReceiptsToContract maps a snapshot, keeping nil as nil (the field is omitted when empty).
func ReceiptsToContract(in []chat.ReceiptState) []proto.ReceiptMsg {
	if in == nil {
		return nil
	}
	out := make([]proto.ReceiptMsg, len(in))
	for i, r := range in {
		out[i] = ReceiptToContract(r)
	}
	return out
}

// ReceiptsToDomain is the inverse of ReceiptsToContract.
func ReceiptsToDomain(in []proto.ReceiptMsg) []chat.ReceiptState {
	if in == nil {
		return nil
	}
	out := make([]chat.ReceiptState, len(in))
	for i, r := range in {
		out[i] = ReceiptToDomain(r)
	}
	return out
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

// attachmentToDomain and attachmentToContract map an attachment claim, nil staying nil.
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
