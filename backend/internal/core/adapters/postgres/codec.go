package postgres

import (
	"encoding/json"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/platform/snowflake"
)

// messageRow is one row in msgColumns order, exactly as Postgres returns it.
type messageRow struct {
	ConvID, ServerID int64
	ClientMsgID      string
	Sender           string
	SenderDevice     string
	Body             string
	Attachment       []byte // jsonb, NULL for a text-only message
	Kind             string
	RefServerID      int64
	Recalled         bool
	Sealed           []byte
}

// messageFromRow turns one row into the domain Message. A NULL attachment leaves
// Message.Attachment nil and kind 'msg' becomes "", so a normal text message encodes
// exactly as it did in v1.
func messageFromRow(r messageRow) (chat.Message, error) {
	a, err := attachmentFromJSON(r.Attachment)
	if err != nil {
		return chat.Message{}, err
	}
	m := chat.Message{
		ConvID: r.ConvID, ServerID: r.ServerID, ClientMsgID: r.ClientMsgID,
		Sender: r.Sender, SenderDevice: r.SenderDevice, Body: r.Body,
		TS:         snowflake.Time(r.ServerID), // the id carries its mint time; every device shows the same
		Attachment: a, RefServerID: r.RefServerID, Recalled: r.Recalled, Sealed: r.Sealed,
	}
	if r.Kind != kindMsg {
		m.Kind = r.Kind
	}
	return m, nil
}

// attachmentJSON encodes the attachment column. proto.Attachment is the JSON codec on purpose:
// it is what the column has always held, so the stored bytes stay identical. nil (a text-only
// message) is a NULL column.
func attachmentJSON(a *chat.Attachment) ([]byte, error) {
	if a == nil {
		return nil, nil
	}
	return json.Marshal(proto.Attachment{MediaID: a.MediaID, Name: a.Name, Size: a.Size, Mime: a.Mime, SHA256: a.SHA256})
}

// attachmentFromJSON decodes the attachment column; NULL is nil.
func attachmentFromJSON(b []byte) (*chat.Attachment, error) {
	if b == nil {
		return nil, nil
	}
	var p proto.Attachment
	if err := json.Unmarshal(b, &p); err != nil {
		return nil, err
	}
	return &chat.Attachment{MediaID: p.MediaID, Name: p.Name, Size: p.Size, Mime: p.Mime, SHA256: p.SHA256}, nil
}
