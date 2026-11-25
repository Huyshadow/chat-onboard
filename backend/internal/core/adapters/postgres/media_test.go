package postgres

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"
	appmedia "github.com/huydang/backend/internal/core/application/media"
	"github.com/huydang/backend/internal/domain/chat"
)

// newMedia builds a 3-chunk upload owned by alice.
func newMedia(sha string) appmedia.Media {
	return appmedia.Media{ID: uuid.NewString(), Owner: "alice", SHA256: sha, Size: 1200, Mime: "image/png", Name: "cat.png", ChunkSize: 512}
}

// TestCreateMediaIsContentAddressed: the same (owner, sha256) posted twice is one upload, so a
// client that crashed before saving the id gets it back, and a re-upload of a finished file is
// free. Another owner with the same bytes gets their own upload (no cross-user leak).
func TestCreateMediaIsContentAddressed(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	first, err := st.CreateMedia(ctx, newMedia("aa"))
	must(t, err)
	again, err := st.CreateMedia(ctx, newMedia("aa"))
	must(t, err)
	if again.ID != first.ID {
		t.Fatalf("second create got id %s, want the existing %s", again.ID, first.ID)
	}
	bobs := newMedia("aa")
	bobs.Owner = "bob"
	other, err := st.CreateMedia(ctx, bobs)
	must(t, err)
	if other.ID == first.ID {
		t.Fatal("bob got alice's upload id: content addressing must be per owner")
	}
	lying := newMedia("aa")
	lying.Size = 999
	if _, err := st.CreateMedia(ctx, lying); !errors.Is(err, appmedia.ErrSizeMismatch) {
		t.Fatalf("same sha256 with another size: err = %v, want appmedia.ErrSizeMismatch", err)
	}
}

// TestChunksAndComplete: MarkChunk is idempotent and Chunks is the resume checkpoint.
// CompleteMedia flips the flag and drops the chunk rows (the bytes are in one file now).
func TestChunksAndComplete(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	m, err := st.CreateMedia(ctx, newMedia("bb"))
	must(t, err)
	must(t, st.MarkChunk(ctx, m.ID, 2))
	must(t, st.MarkChunk(ctx, m.ID, 0))
	must(t, st.MarkChunk(ctx, m.ID, 2))
	got, err := st.Chunks(ctx, m.ID)
	must(t, err)
	if len(got) != 2 || got[0] != 0 || got[1] != 2 {
		t.Fatalf("chunks = %v, want [0 2]", got)
	}
	must(t, st.CompleteMedia(ctx, m.ID))
	m, err = st.Media(ctx, m.ID)
	must(t, err)
	if !m.Complete {
		t.Fatal("media not complete")
	}
	if _, err := st.Media(ctx, uuid.NewString()); !errors.Is(err, appmedia.ErrNoMedia) {
		t.Fatalf("unknown id: err = %v, want appmedia.ErrNoMedia", err)
	}
}

// TestAttachmentRules pins who may attach and read a file:
//   - an unfinished upload can't be attached;
//   - carol can't attach alice's private file (she could otherwise share it with anyone);
//   - the server's size/mime/sha256 replace whatever the client claimed;
//   - once alice sends it in conv 1, bob (a member) can read it and forward it; carol (not in
//     conv 1) still can't read it.
func TestAttachmentRules(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	attachments := appmedia.NewAttachmentService(st.Pool)
	m, err := st.CreateMedia(ctx, newMedia("cc"))
	must(t, err)
	claim := chat.Attachment{MediaID: m.ID, Name: "holiday.png", Size: 1, Mime: "text/html", SHA256: "x"}
	if _, err := attachments.AttachmentFor(ctx, "alice", claim); !errors.Is(err, appmedia.ErrMediaUnusable) {
		t.Fatalf("incomplete: err = %v, want appmedia.ErrMediaUnusable", err)
	}
	must(t, st.CompleteMedia(ctx, m.ID))
	if _, err := attachments.AttachmentFor(ctx, "carol", claim); !errors.Is(err, appmedia.ErrMediaUnusable) {
		t.Fatalf("carol attaching alice's file: err = %v, want appmedia.ErrMediaUnusable", err)
	}
	if _, err := attachments.AttachmentFor(ctx, "alice", chat.Attachment{MediaID: "not-a-uuid"}); !errors.Is(err, appmedia.ErrMediaUnusable) {
		t.Fatalf("bad id: err = %v, want appmedia.ErrMediaUnusable", err)
	}
	att, err := attachments.AttachmentFor(ctx, "alice", claim)
	must(t, err)
	want := chat.Attachment{MediaID: m.ID, Name: "holiday.png", Size: 1200, Mime: "image/png", SHA256: "cc"}
	if att != want {
		t.Fatalf("attachment = %+v, want the server's %+v", att, want)
	}
	if ok, _ := st.CanReadMedia(ctx, m.ID, "bob"); ok {
		t.Fatal("bob can read before anything was shared with him")
	}

	in := msg("file-1")
	in.Attachment = &att
	sent, _, err := st.Save(ctx, in, 1, nil)
	must(t, err)
	if sent.Attachment == nil || *sent.Attachment != want {
		t.Fatalf("appended message attachment = %+v", sent.Attachment)
	}
	page, _, err := st.History(ctx, 1, 0, 10)
	must(t, err)
	if len(page) != 1 || page[0].Attachment == nil || *page[0].Attachment != want {
		t.Fatalf("history lost the attachment: %+v", page)
	}
	if ok, _ := st.CanReadMedia(ctx, m.ID, "bob"); !ok {
		t.Fatal("bob is in conv 1 and must be able to read the file")
	}
	if ok, _ := st.CanReadMedia(ctx, m.ID, "carol"); ok {
		t.Fatal("carol is not in conv 1 and must not read the file")
	}
	if _, err := attachments.AttachmentFor(ctx, "bob", chat.Attachment{MediaID: m.ID}); err != nil {
		t.Fatalf("bob forwarding a file shared with him: %v", err)
	}
	if fwd, _ := attachments.AttachmentFor(ctx, "bob", chat.Attachment{MediaID: m.ID}); fwd.Name != "cat.png" {
		t.Fatalf("empty name should default to the upload's name, got %q", fwd.Name)
	}
}

// TestMarkChunkAfterComplete (review 3, #5): a chunk that arrives after the upload finished must
// not leave a row behind, and the caller is told so it can delete the file.
func TestMarkChunkAfterComplete(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	m, err := st.CreateMedia(ctx, newMedia("dd"))
	must(t, err)
	must(t, st.MarkChunk(ctx, m.ID, 0))
	must(t, st.MarkChunk(ctx, m.ID, 1))
	must(t, st.ForgetChunks(ctx, m.ID, 0))
	if got, _ := st.Chunks(ctx, m.ID); len(got) != 1 || got[0] != 1 {
		t.Fatalf("after forgetting 0: chunks = %v, want [1]", got)
	}
	must(t, st.CompleteMedia(ctx, m.ID))
	if err := st.MarkChunk(ctx, m.ID, 2); !errors.Is(err, appmedia.ErrMediaComplete) {
		t.Fatalf("late chunk: err = %v, want appmedia.ErrMediaComplete", err)
	}
	if got, _ := st.Chunks(ctx, m.ID); len(got) != 0 {
		t.Fatalf("late chunk left rows %v", got)
	}
}
