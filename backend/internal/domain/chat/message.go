package chat

import "github.com/huydang/backend/internal/domain/conversation"

type Attachment struct {
	MediaID string
	Name    string
	Size    int64
	Mime    string
	SHA256  string
}
type NewMessage struct {
	ConvID, Seq, Epoch                          int64
	Partition                                   int
	SenderUser, SenderDevice, ClientMsgID, Body string
	DevSeq                                      int64
	Inc                                         string
	Attachment                                  *Attachment
	Kind                                        string
	RefSeq                                      int64
	Sealed                                      []byte
}
type Message struct {
	ConvID, Seq                             int64
	ServerMsgID, Sender, SenderDevice, Body string
	TS                                      int64
	Attachment                              *Attachment
	Kind                                    string
	RefSeq                                  int64
	Recalled                                bool
	Sealed                                  []byte
}
type Receipt struct {
	ConvID, UpToSeq int64
	User, Device    string
}

var _ = conversation.Partitions
