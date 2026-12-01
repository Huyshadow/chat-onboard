package chat_test

import (
	"context"
	"errors"
	"testing"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/domain/identity"
)

// sendFakes records every call the use case makes, in order, so a test can assert both what was
// asked and what was never asked.
type sendFakes struct {
	calls []string

	member    bool
	memberErr error
	modeOn    bool
	modeErr   error
	attErr    error

	epoch, mine  int64 // mine != 0 means this node holds the lease
	owner        conversation.Owner
	ownerFound   bool
	ownerErr     error
	acquireOK    bool
	appendErr    error
	scheduled    []chat.Message
	cancelInSend context.CancelFunc

	fencedArgs [3]int64
	pgEpoch    int64
	forwarded  int
}

func (f *sendFakes) note(s string) { f.calls = append(f.calls, s) }

func (f *sendFakes) IsMember(context.Context, int64, string) (bool, error) {
	f.note("member")
	return f.member, f.memberErr
}
func (f *sendFakes) E2EESince(context.Context, int64) (int64, bool, error) {
	f.note("mode")
	return 0, f.modeOn, f.modeErr
}
func (f *sendFakes) AttachmentFor(_ context.Context, _ string, c chat.Attachment) (chat.Attachment, error) {
	f.note("attachment")
	c.Name = "server-name"
	return c, f.attErr
}
func (f *sendFakes) Epoch(int) (int64, bool) { f.note("epoch"); return f.epoch, f.mine != 0 }
func (f *sendFakes) Owner(context.Context, int) (conversation.Owner, bool, error) {
	f.note("owner")
	return f.owner, f.ownerFound, f.ownerErr
}
func (f *sendFakes) TryAcquireWithinShare(context.Context, int) (int64, bool, error) {
	f.note("acquire")
	return 7, f.acquireOK, nil
}
func (f *sendFakes) Fenced(_ context.Context, p int, epoch, seen int64) error {
	f.note("fenced")
	f.fencedArgs = [3]int64{int64(p), epoch, seen}
	return nil
}
func (f *sendFakes) PartitionEpoch(context.Context, int) (int64, error) {
	f.note("pgepoch")
	return f.pgEpoch, nil
}
func (f *sendFakes) Send(_ context.Context, _ conversation.Owner, _ appchat.SendCommand) (appchat.SendResult, error) {
	f.note("forward")
	f.forwarded++
	return appchat.SendResult{Seq: 99}, nil
}
func (f *sendFakes) Schedule(_ context.Context, m chat.Message) {
	f.note("schedule")
	if f.cancelInSend != nil {
		f.cancelInSend()
	}
	f.scheduled = append(f.scheduled, m)
}

// Append makes the fake double as the sequencer's MessageAppender.
func (f *sendFakes) MaxSeq(context.Context, int64) (int64, error) { return 0, nil }
func (f *sendFakes) Append(_ context.Context, m chat.NewMessage) (chat.Message, bool, error) {
	f.note("append")
	if f.appendErr != nil {
		return chat.Message{}, false, f.appendErr
	}
	return chat.Message{ConvID: m.ConvID, ServerID: m.ServerID, ServerMsgID: "srv-1", TS: 1762230000123,
		Sender: m.SenderUser, Attachment: m.Attachment}, false, nil
}

func (f *sendFakes) service() *appchat.SendService {
	return appchat.NewSendService(appchat.SendDeps{
		Node: "core-1", Members: f, Modes: f, Attachments: f, Owners: f, Epochs: f,
		Seq: appchat.NewSequencer(f), Forward: f, Deliver: f,
	})
}

func newFakes() *sendFakes {
	return &sendFakes{member: true, mine: 1, epoch: 7, acquireOK: true}
}

func sendCmd() appchat.SendCommand {
	return appchat.SendCommand{
		Caller:  identity.Caller{User: "alice", Device: "phone"},
		Message: chat.NewMessage{ConvID: 5, ClientMsgID: "c-1", Body: "hi", Inc: "life"},
	}
}

func called(f *sendFakes, name string) bool {
	for _, c := range f.calls {
		if c == name {
			return true
		}
	}
	return false
}

// A request another core forwarded here must never be forwarded again: if ownership moved while
// it was in flight, two cores could bounce it between them forever.
func TestForwardedRequestNeverForwardsAgain(t *testing.T) {
	f := newFakes()
	f.mine = 0
	f.ownerFound, f.owner = true, conversation.Owner{Node: "core-2", Addr: "http://core-2", Epoch: 9}
	cmd := sendCmd()
	cmd.Forwarded = true
	_, err := f.service().Execute(context.Background(), cmd)
	if !errors.Is(err, appchat.ErrRetry) {
		t.Fatalf("err = %v, want ErrRetry", err)
	}
	if f.forwarded != 0 || called(f, "append") {
		t.Fatalf("forwarded=%d calls=%v: a forwarded request must not hop again or commit", f.forwarded, f.calls)
	}

	// The same situation from a client forwards exactly once.
	f2 := newFakes()
	f2.mine = 0
	f2.ownerFound, f2.owner = true, f.owner
	res, err := f2.service().Execute(context.Background(), sendCmd())
	if err != nil || res.Seq != 99 || f2.forwarded != 1 {
		t.Fatalf("res=%+v err=%v forwarded=%d, want the owner's answer after one hop", res, err, f2.forwarded)
	}
}

// The commit is the point of no return: even if the request's context dies right after it,
// delivery is still scheduled once, with the committed message.
func TestCancelledRequestStillDelivers(t *testing.T) {
	f := newFakes()
	ctx, cancel := context.WithCancel(context.Background())
	f.cancelInSend = cancel
	res, err := f.service().Execute(ctx, sendCmd())
	if err != nil {
		t.Fatal(err)
	}
	if len(f.scheduled) != 1 || f.scheduled[0].ServerID != res.Seq || f.scheduled[0].ServerMsgID != "srv-1" {
		t.Fatalf("scheduled = %+v, want the committed message once", f.scheduled)
	}
	if res.ClientMsgID != "c-1" || res.ServerMsgID != "srv-1" || res.ConvID != 5 || res.Seq != 1 || res.TS != 1762230000123 {
		t.Fatalf("result = %+v", res)
	}
}

// The order of the checks is part of the contract: each failure must happen before the next
// check can cost anything.
func TestSendOrderOfChecks(t *testing.T) {
	att := &chat.Attachment{MediaID: "m-1", Name: "a.txt"}
	cases := []struct {
		name    string
		setup   func(*sendFakes, *appchat.SendCommand)
		want    error
		never   []string
		wantHit []string
	}{
		{"not a member is forbidden before any mode or attachment call",
			func(f *sendFakes, c *appchat.SendCommand) { f.member = false; c.Message.Attachment = att },
			appchat.ErrForbidden, []string{"mode", "attachment", "epoch", "append"}, nil},
		{"a membership error is retry",
			func(f *sendFakes, c *appchat.SendCommand) { f.memberErr = errors.New("db down") },
			appchat.ErrRetry, []string{"mode", "append"}, nil},
		{"a mode error is retry",
			func(f *sendFakes, c *appchat.SendCommand) {
				f.modeErr = errors.New("db down")
				c.Message.Attachment = att
			},
			appchat.ErrRetry, []string{"attachment", "epoch", "append"}, []string{"mode"}},
		{"plaintext into an encrypted conversation is a bad request",
			func(f *sendFakes, c *appchat.SendCommand) { f.modeOn = true; c.Message.Attachment = att },
			appchat.ErrBadRequest, []string{"attachment", "epoch", "append"}, nil},
		{"sealed skips the mode lookup",
			func(f *sendFakes, c *appchat.SendCommand) {
				f.modeOn = true
				c.Message.Body = ""
				c.Message.Sealed = []byte{1}
			},
			nil, []string{"mode"}, []string{"append", "schedule"}},
		{"a recall skips the mode lookup",
			func(f *sendFakes, c *appchat.SendCommand) {
				f.modeOn = true
				c.Message.Kind = "recall"
				c.Message.Body = ""
			},
			nil, []string{"mode"}, []string{"append"}},
		{"an unusable attachment fails before any ownership call",
			func(f *sendFakes, c *appchat.SendCommand) {
				f.attErr = appchat.ErrAttachmentUnusable
				c.Message.Attachment = att
			},
			appchat.ErrAttachmentUnusable, []string{"epoch", "owner", "append"}, nil},
		{"any other attachment error is retry",
			func(f *sendFakes, c *appchat.SendCommand) {
				f.attErr = errors.New("db down")
				c.Message.Attachment = att
			},
			appchat.ErrRetry, []string{"epoch", "append"}, nil},
		{"a lost lease that Redis still names is retry, never a guess",
			func(f *sendFakes, c *appchat.SendCommand) {
				f.mine = 0
				f.ownerFound, f.owner = true, conversation.Owner{Node: "core-1", Addr: "x", Epoch: 3}
			},
			appchat.ErrRetry, []string{"acquire", "forward", "append"}, nil},
		{"an unowned partition is acquired",
			func(f *sendFakes, c *appchat.SendCommand) { f.mine = 0 },
			nil, []string{"forward"}, []string{"acquire", "append"}},
		{"an acquire that does not win is retry",
			func(f *sendFakes, c *appchat.SendCommand) { f.mine = 0; f.acquireOK = false },
			appchat.ErrRetry, []string{"append"}, []string{"acquire"}},
		{"a reused client id comes back as the domain error",
			func(f *sendFakes, c *appchat.SendCommand) { f.appendErr = chat.ErrIDReused },
			chat.ErrIDReused, []string{"schedule"}, []string{"append"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakes()
			cmd := sendCmd()
			tc.setup(f, &cmd)
			_, err := f.service().Execute(context.Background(), cmd)
			if tc.want == nil && err != nil || tc.want != nil && !errors.Is(err, tc.want) {
				t.Fatalf("err = %v, want %v (calls %v)", err, tc.want, f.calls)
			}
			for _, n := range tc.never {
				if called(f, n) {
					t.Fatalf("%q was called: %v", n, f.calls)
				}
			}
			for _, n := range tc.wantHit {
				if !called(f, n) {
					t.Fatalf("%q was not called: %v", n, f.calls)
				}
			}
		})
	}
}

// The server's version of the attachment is what gets stored, and the caller identity is stamped
// on the message here, not trusted from the request body.
func TestSendStampsCallerAndServerAttachment(t *testing.T) {
	f := newFakes()
	var got chat.NewMessage
	cmd := sendCmd()
	cmd.Message.SenderUser = "mallory"
	cmd.Message.Attachment = &chat.Attachment{MediaID: "m-1", Name: "client-name"}
	svc := appchat.NewSendService(appchat.SendDeps{
		Node: "core-1", Members: f, Modes: f, Attachments: f, Owners: f, Epochs: f,
		Seq: appchat.NewSequencer(spyAppender{f, &got}), Forward: f, Deliver: f,
	})
	if _, err := svc.Execute(context.Background(), cmd); err != nil {
		t.Fatal(err)
	}
	if got.SenderUser != "alice" || got.SenderDevice != "phone" || got.Attachment == nil || got.Attachment.Name != "server-name" || got.Epoch != 7 {
		t.Fatalf("appended %+v", got)
	}
}

type spyAppender struct {
	*sendFakes
	got *chat.NewMessage
}

func (s spyAppender) Append(ctx context.Context, m chat.NewMessage) (chat.Message, bool, error) {
	*s.got = m
	return s.sendFakes.Append(ctx, m)
}

// An epoch fence means this core lost the partition without noticing: heal the lease table from
// what Postgres saw, then tell the client to retry (it will land on the new owner).
func TestFencedHealsAndRetries(t *testing.T) {
	f := newFakes()
	f.appendErr = conversation.ErrFenced
	f.pgEpoch = 11
	_, err := f.service().Execute(context.Background(), sendCmd())
	if !errors.Is(err, appchat.ErrRetry) {
		t.Fatalf("err = %v, want ErrRetry", err)
	}
	if want := [3]int64{int64(conversation.PartitionOf(5)), 7, 11}; f.fencedArgs != want {
		t.Fatalf("Fenced(p, epoch, seen) = %v, want %v", f.fencedArgs, want)
	}
	if called(f, "schedule") {
		t.Fatal("a fenced append must not schedule delivery")
	}
}
