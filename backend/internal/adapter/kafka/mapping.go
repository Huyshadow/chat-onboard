package kafka

import (
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
)

func MessageToDomain(m proto.Message) chat.Message {
	var a *chat.Attachment
	if m.Attachment != nil {
		a = &chat.Attachment{MediaID: m.Attachment.MediaID, Name: m.Attachment.Name, Size: m.Attachment.Size, Mime: m.Attachment.Mime, SHA256: m.Attachment.SHA256}
	}
	return chat.Message{ConvID: m.ConvID, Seq: m.Seq, ServerMsgID: m.ServerMsgID, Sender: m.Sender, SenderDevice: m.SenderDevice, Body: m.Body, TS: m.TS, Attachment: a, Kind: m.Kind, RefSeq: m.RefSeq, Recalled: m.Recalled, Sealed: m.Sealed}
}
func MessageToContract(m chat.Message) proto.Message {
	var a *proto.Attachment
	if m.Attachment != nil {
		a = &proto.Attachment{MediaID: m.Attachment.MediaID, Name: m.Attachment.Name, Size: m.Attachment.Size, Mime: m.Attachment.Mime, SHA256: m.Attachment.SHA256}
	}
	return proto.Message{ConvID: m.ConvID, Seq: m.Seq, ServerMsgID: m.ServerMsgID, Sender: m.Sender, SenderDevice: m.SenderDevice, Body: m.Body, TS: m.TS, Attachment: a, Kind: m.Kind, RefSeq: m.RefSeq, Recalled: m.Recalled, Sealed: m.Sealed}
}
func SendToDomain(m proto.SendMsg) chat.NewMessage {
	var a *chat.Attachment
	if m.Attachment != nil {
		a = &chat.Attachment{MediaID: m.Attachment.MediaID, Name: m.Attachment.Name, Size: m.Attachment.Size, Mime: m.Attachment.Mime, SHA256: m.Attachment.SHA256}
	}
	return chat.NewMessage{ConvID: m.ConvID, ClientMsgID: m.ClientMsgID, Body: m.Body, DevSeq: m.DevSeq, Inc: m.Inc, Attachment: a, Kind: m.Kind, RefSeq: m.RefSeq, Sealed: m.Sealed}
}
func SendToContract(m chat.NewMessage) proto.SendMsg {
	var a *proto.Attachment
	if m.Attachment != nil {
		a = &proto.Attachment{MediaID: m.Attachment.MediaID, Name: m.Attachment.Name, Size: m.Attachment.Size, Mime: m.Attachment.Mime, SHA256: m.Attachment.SHA256}
	}
	return proto.SendMsg{ConvID: m.ConvID, ClientMsgID: m.ClientMsgID, Body: m.Body, DevSeq: m.DevSeq, Inc: m.Inc, Attachment: a, Kind: m.Kind, RefSeq: m.RefSeq, Sealed: m.Sealed}
}
