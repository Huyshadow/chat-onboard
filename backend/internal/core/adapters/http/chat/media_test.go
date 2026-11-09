package chat_test

import (
	"context"
	appmedia "github.com/huydang/backend/internal/core/application/media"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/contract/proto"
)

// TestSendWithAttachment (ZL-M3): a SEND may reference only a finished file the sender can read,
// the ACKed message carries the SERVER's attachment (not the client's claimed mime), and SYNC
// returns it. A caption is optional when there is a file.
func TestSendWithAttachment(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	m, err := e.st.CreateMedia(ctx, appmedia.Media{ID: uuid.NewString(), Owner: "alice", SHA256: "ab",
		Size: 10, Mime: "video/mp4", Name: "clip.mp4", ChunkSize: 524288})
	must(t, err)
	claim := &proto.Attachment{MediaID: m.ID, Name: "clip.mp4", Mime: "text/html"}

	send := proto.SendMsg{ConvID: 1, ClientMsgID: "f-1", Attachment: claim}
	if code := post(t, srv.URL, "/send", "alice", "phone", send, nil); code != http.StatusBadRequest {
		t.Fatalf("unfinished upload: status = %d, want 400", code)
	}
	must(t, e.st.CompleteMedia(ctx, m.ID))
	if code := post(t, srv.URL, "/send", "bob", "pc", proto.SendMsg{ConvID: 1, ClientMsgID: "f-2", Attachment: claim}, nil); code != http.StatusBadRequest {
		t.Fatalf("bob attaching alice's private file: status = %d, want 400", code)
	}
	long := *claim
	long.Name = strings.Repeat("x", 256)
	if code := post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "f-3", Attachment: &long}, nil); code != http.StatusBadRequest {
		t.Fatalf("256-byte name: status = %d, want 400", code)
	}
	nul := *claim
	nul.Name = "a\x00b"
	if code := post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "f-5", Attachment: &nul}, nil); code != http.StatusBadRequest {
		t.Fatalf("NUL in name: status = %d, want 400 (review 3, #2: it was a 500 retried forever)", code)
	}
	if code := post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "f-6", Body: "a\x00b"}, nil); code != http.StatusBadRequest {
		t.Fatalf("NUL in body: status = %d, want 400", code)
	}
	if code := post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "f-4"}, nil); code != http.StatusBadRequest {
		t.Fatalf("no body and no attachment: status = %d, want 400", code)
	}

	var ack proto.AckMsg
	if code := post(t, srv.URL, "/send", "alice", "phone", send, &ack); code != http.StatusOK {
		t.Fatalf("finished upload: status = %d, want 200", code)
	}
	var page proto.SyncResultMsg
	post(t, srv.URL, "/sync", "bob", "pc", proto.SyncMsg{ConvID: 1}, &page)
	if len(page.Messages) != 1 || page.Messages[0].Attachment == nil {
		t.Fatalf("sync = %+v, want one message with an attachment", page)
	}
	if got := page.Messages[0].Attachment; got.Mime != "video/mp4" || got.Size != 10 || got.SHA256 != "ab" {
		t.Fatalf("attachment = %+v, want the server's mime/size/sha256", got)
	}
}
