package cli

import (
	appclient "github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
)

// Mapping between the wire types the CLI still speaks and the client application's types. R9b
// moves these into the TCP adapter and deletes the package.

func pending(m proto.SendMsg) appclient.PendingMessage {
	p := appclient.PendingMessage{ConvID: m.ConvID, ClientMsgID: m.ClientMsgID, Body: m.Body, DevSeq: m.DevSeq, Inc: m.Inc,
		Kind: m.Kind, RefSeq: m.RefSeq, Sealed: m.Sealed}
	if a := m.Attachment; a != nil {
		p.Attachment = &chat.Attachment{MediaID: a.MediaID, Name: a.Name, Size: a.Size, Mime: a.Mime, SHA256: a.SHA256}
	}
	return p
}

func wire(p appclient.PendingMessage) proto.SendMsg {
	m := proto.SendMsg{ConvID: p.ConvID, ClientMsgID: p.ClientMsgID, Body: p.Body, DevSeq: p.DevSeq, Inc: p.Inc,
		Kind: p.Kind, RefSeq: p.RefSeq, Sealed: p.Sealed}
	if a := p.Attachment; a != nil {
		m.Attachment = &proto.Attachment{MediaID: a.MediaID, Name: a.Name, Size: a.Size, Mime: a.Mime, SHA256: a.SHA256}
	}
	return m
}

func chatMessage(m proto.Message) chat.Message {
	out := chat.Message{ConvID: m.ConvID, Seq: m.Seq, ServerMsgID: m.ServerMsgID, Sender: m.Sender, SenderDevice: m.SenderDevice,
		Body: m.Body, TS: m.TS, Kind: m.Kind, RefSeq: m.RefSeq, Recalled: m.Recalled, Sealed: m.Sealed}
	if a := m.Attachment; a != nil {
		out.Attachment = &chat.Attachment{MediaID: a.MediaID, Name: a.Name, Size: a.Size, Mime: a.Mime, SHA256: a.SHA256}
	}
	return out
}
