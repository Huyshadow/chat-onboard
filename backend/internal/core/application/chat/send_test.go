package chat_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/identity"
	"github.com/huydang/backend/internal/domain/queue"
)

// sendFakes stands in for every port of the SEND_BATCH use case. Save dedupes by client_msg_id
// like the real store.
type sendFakes struct {
	member  bool
	e2ee    bool
	saved   map[string]chat.Message
	nextID  int64
	saveErr map[string]error
	parts   []int
	woken   [][]int
	devices []queue.Device
}

func newFakes() *sendFakes {
	return &sendFakes{member: true, saved: map[string]chat.Message{}, nextID: 100, saveErr: map[string]error{}, parts: []int{2, 9}}
}

func (f *sendFakes) IsMember(context.Context, int64, string) (bool, error) { return f.member, nil }
func (f *sendFakes) E2EESince(context.Context, int64) (int64, bool, error) {
	return 0, f.e2ee, nil
}
func (f *sendFakes) AttachmentFor(_ context.Context, _ string, c chat.Attachment) (chat.Attachment, error) {
	if c.MediaID == "bad" {
		return chat.Attachment{}, chat.ErrAttachmentUnusable
	}
	c.Size = 42 // the server's own copy
	return c, nil
}
func (f *sendFakes) Next() (int64, error) { f.nextID++; return f.nextID, nil }
func (f *sendFakes) TargetPartitions(_ context.Context, _ int64, sender queue.Device) ([]int, error) {
	f.devices = append(f.devices, sender)
	return f.parts, nil
}
func (f *sendFakes) Save(_ context.Context, m chat.NewMessage, id int64, parts []int) (chat.Message, bool, error) {
	if err := f.saveErr[m.ClientMsgID]; err != nil {
		return chat.Message{}, false, err
	}
	if old, ok := f.saved[m.ClientMsgID]; ok {
		return old, true, nil
	}
	out := chat.Message{ConvID: m.ConvID, ServerID: id, ClientMsgID: m.ClientMsgID, Body: m.Body, Attachment: m.Attachment, TS: 7}
	f.saved[m.ClientMsgID] = out
	return out, false, nil
}
func (f *sendFakes) Wake(parts []int) { f.woken = append(f.woken, parts) }

func service(f *sendFakes) *appchat.SendService {
	return appchat.NewSendService(appchat.SendDeps{Members: f, Modes: f, Attachments: f, IDs: f, Targets: f, Store: f, Wake: f})
}

var alicePhone = identity.Caller{User: "alice", Device: "phone"}

func text(id, body string) chat.NewMessage {
	return chat.NewMessage{ConvID: 1, ClientMsgID: id, Body: body}
}

func statuses(out []appchat.SendOutcome) string {
	s := make([]string, len(out))
	for i, o := range out {
		s[i] = o.ClientMsgID + ":" + o.Status
		if o.Code != "" {
			s[i] += "/" + o.Code
		}
	}
	return strings.Join(s, " ")
}

// TestExecuteBatchOK: every message is saved with a fresh server_id, in batch order, with the
// sender filled in from the caller, and the worker is woken for the target partitions.
func TestExecuteBatchOK(t *testing.T) {
	f := newFakes()
	out, err := service(f).ExecuteBatch(context.Background(), alicePhone, 1, []chat.NewMessage{text("a", "1"), text("b", "2")})
	if err != nil {
		t.Fatal(err)
	}
	if got := statuses(out); got != "a:OK b:OK" {
		t.Fatalf("outcomes = %s", got)
	}
	if out[0].ServerID != 101 || out[1].ServerID != 102 || out[0].TS != 7 {
		t.Fatalf("ids = %d %d ts %d, want 101 102 in order, ts from the store", out[0].ServerID, out[1].ServerID, out[0].TS)
	}
	if len(f.woken) != 1 || !slices.Equal(f.woken[0], []int{2, 9}) {
		t.Fatalf("woken = %v, want one wake of [2 9]", f.woken)
	}
	if f.devices[0] != (queue.Device{User: "alice", Device: "phone"}) {
		t.Fatalf("targets asked for sender %v, want alice/phone", f.devices[0])
	}
}

// TestExecuteBatchDupReturnsOldID: a resent batch (ACK lost) answers DUP with the first server_id.
func TestExecuteBatchDupReturnsOldID(t *testing.T) {
	f := newFakes()
	svc := service(f)
	first, _ := svc.ExecuteBatch(context.Background(), alicePhone, 1, []chat.NewMessage{text("a", "1")})
	again, err := svc.ExecuteBatch(context.Background(), alicePhone, 1, []chat.NewMessage{text("a", "1"), text("b", "2")})
	if err != nil {
		t.Fatal(err)
	}
	if got := statuses(again); got != "a:DUP b:OK" || again[0].ServerID != first[0].ServerID {
		t.Fatalf("outcomes = %s, a = %d want DUP with %d", got, again[0].ServerID, first[0].ServerID)
	}
}

// TestExecuteBatchNotMember: nothing is saved and every message is REJECTED forbidden (final).
func TestExecuteBatchNotMember(t *testing.T) {
	f := newFakes()
	f.member = false
	out, err := service(f).ExecuteBatch(context.Background(), alicePhone, 1, []chat.NewMessage{text("a", "1"), text("b", "2")})
	if err != nil {
		t.Fatal(err)
	}
	if got := statuses(out); got != "a:REJECTED/forbidden b:REJECTED/forbidden" || len(f.saved) != 0 {
		t.Fatalf("outcomes = %s, saved %d", got, len(f.saved))
	}
}

// TestExecuteBatchPerMessageRejects: a plaintext message in an E2EE conversation, an unusable
// attachment, a recall that is not allowed and an id reused in another chat are each REJECTED,
// and the others in the batch still go through.
func TestExecuteBatchPerMessageRejects(t *testing.T) {
	f := newFakes()
	f.e2ee = true
	sealed := chat.NewMessage{ConvID: 1, ClientMsgID: "s", Sealed: []byte{1}}
	badFile := chat.NewMessage{ConvID: 1, ClientMsgID: "f", Sealed: []byte{1}, Attachment: &chat.Attachment{MediaID: "bad"}}
	recall := chat.NewMessage{ConvID: 1, ClientMsgID: "r", Kind: "recall", RefServerID: 5}
	reused := chat.NewMessage{ConvID: 1, ClientMsgID: "x", Sealed: []byte{1}}
	f.saveErr["r"], f.saveErr["x"] = chat.ErrNotAllowed, chat.ErrIDReused
	out, err := service(f).ExecuteBatch(context.Background(), alicePhone, 1,
		[]chat.NewMessage{text("p", "plain"), sealed, badFile, recall, reused})
	if err != nil {
		t.Fatal(err)
	}
	want := "p:REJECTED/bad_request s:OK f:REJECTED/attachment_unusable r:REJECTED/not_allowed x:REJECTED/bad_request"
	if got := statuses(out); got != want {
		t.Fatalf("outcomes = %s\nwant       %s", got, want)
	}
}

// TestExecuteBatchLimits: an empty batch, more than 12 messages, more than 64 KB of content, or a
// message for another conversation is a bad request for the whole batch.
func TestExecuteBatchLimits(t *testing.T) {
	f := newFakes()
	svc := service(f)
	big := strings.Repeat("x", 4000)
	thirteen := make([]chat.NewMessage, 13)
	for i := range thirteen {
		thirteen[i] = text(string(rune('a'+i)), "x")
	}
	heavy := make([]chat.NewMessage, 12)
	for i := range heavy {
		heavy[i] = chat.NewMessage{ConvID: 1, ClientMsgID: string(rune('a' + i)), Sealed: make([]byte, 6000), Body: ""}
	}
	other := text("o", "x")
	other.ConvID = 2
	for name, batch := range map[string][]chat.NewMessage{"empty": nil, "13 messages": thirteen,
		"over 64 KB": heavy, "other conversation": {text("a", big), other}} {
		if _, err := svc.ExecuteBatch(context.Background(), alicePhone, 1, batch); !errors.Is(err, appchat.ErrBadRequest) {
			t.Errorf("%s: err = %v, want ErrBadRequest", name, err)
		}
	}
	if len(f.saved) != 0 {
		t.Fatalf("%d messages saved from refused batches", len(f.saved))
	}
}

// TestExecuteBatchTransientErrorRetriesWholeBatch: a store failure mid-batch answers ErrRetry; the
// client resends the SAME batch and the ones already saved come back DUP, so order holds.
func TestExecuteBatchTransientErrorRetriesWholeBatch(t *testing.T) {
	f := newFakes()
	f.saveErr["b"] = errors.New("connection reset")
	svc := service(f)
	if _, err := svc.ExecuteBatch(context.Background(), alicePhone, 1, []chat.NewMessage{text("a", "1"), text("b", "2")}); !errors.Is(err, appchat.ErrRetry) {
		t.Fatalf("err = %v, want ErrRetry", err)
	}
	if len(f.woken) != 1 {
		t.Fatalf("woken %d times, want once for the message that did commit", len(f.woken))
	}
	delete(f.saveErr, "b")
	out, err := svc.ExecuteBatch(context.Background(), alicePhone, 1, []chat.NewMessage{text("a", "1"), text("b", "2")})
	if err != nil || statuses(out) != "a:DUP b:OK" {
		t.Fatalf("resend = %s, %v; want a:DUP b:OK", statuses(out), err)
	}
}

// TestExecuteBatchRevokedDevice: a revoked device or disabled user is refused as a whole.
func TestExecuteBatchRevokedDevice(t *testing.T) {
	f := newFakes()
	f.saveErr["a"] = chat.ErrDeviceRevoked
	if _, err := service(f).ExecuteBatch(context.Background(), alicePhone, 1, []chat.NewMessage{text("a", "1")}); !errors.Is(err, appchat.ErrForbidden) {
		t.Fatalf("err = %v, want ErrForbidden", err)
	}
}
