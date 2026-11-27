package chat_test

import (
	"context"
	"errors"
	"fmt"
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
	attErr    map[string]error // media id -> AttachmentFor error

	epoch, mine  int64 // mine != 0 means this node holds the lease
	owner        conversation.Owner
	ownerFound   bool
	ownerErr     error
	acquireOK    bool
	appendErr    error
	dup          map[string]bool   // client ids the fake log already holds
	reject       map[string]string // client id -> rejection code
	appended     [][]chat.NewMessage
	scheduled    [][]chat.Message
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
	return c, f.attErr[c.MediaID]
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
func (f *sendFakes) SendBatch(_ context.Context, _ conversation.Owner, cmd appchat.SendBatchCommand) (appchat.SendBatchResult, error) {
	f.note("forward")
	f.forwarded++
	return appchat.SendBatchResult{ConvID: cmd.ConvID, Items: []appchat.AckItem{{ClientMsgID: "from-owner", Status: chat.ItemOK, ServerID: 99}}}, nil
}
func (f *sendFakes) Schedule(_ context.Context, ms ...chat.Message) {
	f.note("schedule")
	if f.cancelInSend != nil {
		f.cancelInSend()
	}
	f.scheduled = append(f.scheduled, ms)
}

// MaxSeq and AppendBatch make the fake double as the sequencer's MessageAppender: written items
// get server_ids from ms[0].ServerID, every member (alice, bob) one pts per message.
func (f *sendFakes) MaxSeq(context.Context, int64) (int64, error) { return 0, nil }
func (f *sendFakes) AppendBatch(_ context.Context, ms []chat.NewMessage) ([]chat.BatchItem, error) {
	f.note("append")
	f.appended = append(f.appended, ms)
	if f.appendErr != nil {
		return nil, f.appendErr
	}
	out := make([]chat.BatchItem, len(ms))
	next := ms[0].ServerID
	for i, m := range ms {
		switch {
		case f.reject[m.ClientMsgID] != "":
			out[i] = chat.BatchItem{Status: chat.ItemRejected, Code: f.reject[m.ClientMsgID]}
		case f.dup[m.ClientMsgID]:
			out[i] = chat.BatchItem{Status: chat.ItemDup, Msg: chat.Message{ConvID: m.ConvID, ServerID: 1, ServerMsgID: "old",
				ClientMsgID: m.ClientMsgID, Pts: map[string]chat.UserPts{"alice": {Pts: 1, PtsCount: 1}}}}
		default:
			out[i] = chat.BatchItem{Status: chat.ItemOK, Msg: chat.Message{ConvID: m.ConvID, ServerID: next,
				ServerMsgID: fmt.Sprint("srv-", next), TS: 1762230000123, Sender: m.SenderUser, ClientMsgID: m.ClientMsgID,
				Attachment: m.Attachment, Pts: map[string]chat.UserPts{"alice": {Pts: 10 + next, PtsCount: 1}, "bob": {Pts: 20 + next, PtsCount: 1}}}}
			next++
		}
	}
	return out, nil
}

func (f *sendFakes) service() *appchat.SendBatchService {
	return appchat.NewSendBatchService(appchat.SendDeps{
		Node: "core-1", Members: f, Modes: f, Attachments: f, Owners: f, Epochs: f,
		Seq: appchat.NewSequencer(f), Forward: f, Deliver: f,
	})
}

func newFakes() *sendFakes {
	return &sendFakes{member: true, mine: 1, epoch: 7, acquireOK: true}
}

// batchCmd is alice's (phone) batch of text messages with the given ids in conv 5.
func batchCmd(ids ...string) appchat.SendBatchCommand {
	if len(ids) == 0 {
		ids = []string{"c-1"}
	}
	cmd := appchat.SendBatchCommand{Caller: identity.Caller{User: "alice", Device: "phone"}, ConvID: 5}
	for _, id := range ids {
		cmd.Items = append(cmd.Items, chat.NewMessage{ClientMsgID: id, Body: "hi " + id})
	}
	return cmd
}

func called(f *sendFakes, name string) bool {
	for _, c := range f.calls {
		if c == name {
			return true
		}
	}
	return false
}

// statuses lists each item's status (and code when rejected), for compact assertions.
func statuses(res appchat.SendBatchResult) []string {
	out := make([]string, len(res.Items))
	for i, it := range res.Items {
		out[i] = string(it.Status)
		if it.Code != "" {
			out[i] += "/" + it.Code
		}
	}
	return out
}

func wantStatuses(t *testing.T, res appchat.SendBatchResult, want ...string) {
	t.Helper()
	got := statuses(res)
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("items = %v, want %v", got, want)
	}
}

// TestSendBatchNotMemberRejectsAll (Ruling R3): a non-member's batch is refused whole: every item
// rejected/forbidden, and nothing past the membership check runs.
func TestSendBatchNotMemberRejectsAll(t *testing.T) {
	f := newFakes()
	f.member = false
	res, err := f.service().Execute(context.Background(), batchCmd("a", "b", "c"))
	if err != nil {
		t.Fatal(err)
	}
	wantStatuses(t, res, "rejected/forbidden", "rejected/forbidden", "rejected/forbidden")
	for i, id := range []string{"a", "b", "c"} {
		if res.Items[i].ClientMsgID != id {
			t.Fatalf("item %d names %q, want %q", i, res.Items[i].ClientMsgID, id)
		}
	}
	for _, n := range []string{"mode", "attachment", "epoch", "append", "schedule"} {
		if called(f, n) {
			t.Fatalf("%q was called for a non-member: %v", n, f.calls)
		}
	}
}

// TestSendBatchRecallAlone (Ruling R2): a recall mixed with other messages is a bad request,
// whole, before any lookup. A recall alone is fine. An empty or too long batch is bad too.
func TestSendBatchRecallAlone(t *testing.T) {
	f := newFakes()
	cmd := batchCmd("a", "r")
	cmd.Items[1].Body, cmd.Items[1].Kind, cmd.Items[1].RefSeq = "", "recall", 1
	if _, err := f.service().Execute(context.Background(), cmd); !errors.Is(err, appchat.ErrBadRequest) {
		t.Fatalf("recall + text: err = %v, want ErrBadRequest", err)
	}
	if len(f.calls) != 0 {
		t.Fatalf("calls %v for a malformed batch, want none", f.calls)
	}
	alone := batchCmd("r")
	alone.Items[0].Body, alone.Items[0].Kind, alone.Items[0].RefSeq = "", "recall", 1
	if res, err := f.service().Execute(context.Background(), alone); err != nil || len(res.Items) != 1 || res.Items[0].Status != chat.ItemOK {
		t.Fatalf("recall alone: %+v, %v; want ok", res, err)
	}
	ids := make([]string, chat.MaxBatch+1)
	for i := range ids {
		ids[i] = fmt.Sprint("m-", i)
	}
	for name, c := range map[string]appchat.SendBatchCommand{"empty": {Caller: alone.Caller, ConvID: 5}, "13 items": batchCmd(ids...)} {
		if _, err := newFakes().service().Execute(context.Background(), c); !errors.Is(err, appchat.ErrBadRequest) {
			t.Fatalf("%s: err = %v, want ErrBadRequest", name, err)
		}
	}
}

// TestSendBatchSchedulesEachMessage: after the commit, delivery gets every message of the batch,
// in order, in ONE call (so their pushes leave in pts order), each with its own per-user pts; the
// ACK carries each message's pts in the CALLER's log.
func TestSendBatchSchedulesEachMessage(t *testing.T) {
	f := newFakes()
	res, err := f.service().Execute(context.Background(), batchCmd("a", "b", "c"))
	if err != nil {
		t.Fatal(err)
	}
	wantStatuses(t, res, "ok", "ok", "ok")
	if len(f.scheduled) != 1 || len(f.scheduled[0]) != 3 {
		t.Fatalf("scheduled = %v, want one call with 3 messages", f.scheduled)
	}
	for i, m := range f.scheduled[0] {
		sid := int64(i + 1)
		if m.ServerID != sid || m.Pts["bob"] != (chat.UserPts{Pts: 20 + sid, PtsCount: 1}) {
			t.Fatalf("scheduled[%d] = server_id %d pts %v, want %d with bob at %d", i, m.ServerID, m.Pts, sid, 20+sid)
		}
		it := res.Items[i]
		if it.ServerID != sid || it.Pts != 10+sid || it.PtsCount != 1 || it.ServerMsgID != fmt.Sprint("srv-", sid) || it.TS != 1762230000123 {
			t.Fatalf("ack item %d = %+v, want server_id %d and alice's pts %d", i, it, sid, 10+sid)
		}
	}
}

// TestSendBatchDupAndRejectedItems (Ruling R3): a dup comes back with its original server_id and
// is delivered again (a commit whose fan-out died is only delivered by this retry); a rejected
// item is not delivered.
func TestSendBatchDupAndRejectedItems(t *testing.T) {
	f := newFakes()
	f.dup = map[string]bool{"b": true}
	f.reject = map[string]string{"c": chat.RejectIDReused}
	res, err := f.service().Execute(context.Background(), batchCmd("a", "b", "c"))
	if err != nil {
		t.Fatal(err)
	}
	wantStatuses(t, res, "ok", "dup", "rejected/id_reused")
	if res.Items[1].ServerID != 1 || res.Items[1].ServerMsgID != "old" {
		t.Fatalf("dup item = %+v, want the original", res.Items[1])
	}
	if len(f.scheduled) != 1 || len(f.scheduled[0]) != 2 {
		t.Fatalf("scheduled = %v, want a and b", f.scheduled)
	}
}

// TestSendBatchAttachmentUnusableRejectsItem (Ruling R3): an unusable attachment rejects only its
// own item; the rest are appended, with the server's version of their attachments.
func TestSendBatchAttachmentUnusableRejectsItem(t *testing.T) {
	f := newFakes()
	f.attErr = map[string]error{"bad": appchat.ErrAttachmentUnusable}
	cmd := batchCmd("a", "b", "c")
	cmd.Items[0].Attachment = &chat.Attachment{MediaID: "good", Name: "client-name"}
	cmd.Items[1].Attachment = &chat.Attachment{MediaID: "bad"}
	res, err := f.service().Execute(context.Background(), cmd)
	if err != nil {
		t.Fatal(err)
	}
	wantStatuses(t, res, "ok", "rejected/attachment_unusable", "ok")
	if len(f.appended) != 1 || len(f.appended[0]) != 2 || f.appended[0][0].Attachment.Name != "server-name" {
		t.Fatalf("appended %+v, want a (server attachment) and c", f.appended)
	}
}

// A request another core forwarded here must never be forwarded again: if ownership moved while
// it was in flight, two cores could bounce it between them forever.
func TestForwardedRequestNeverForwardsAgain(t *testing.T) {
	f := newFakes()
	f.mine = 0
	f.ownerFound, f.owner = true, conversation.Owner{Node: "core-2", Addr: "http://core-2", Epoch: 9}
	cmd := batchCmd()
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
	res, err := f2.service().Execute(context.Background(), batchCmd())
	if err != nil || len(res.Items) != 1 || res.Items[0].ServerID != 99 || f2.forwarded != 1 {
		t.Fatalf("res=%+v err=%v forwarded=%d, want the owner's answer after one hop", res, err, f2.forwarded)
	}
}

// The commit is the point of no return: even if the request's context dies right after it,
// delivery is still scheduled once, with the committed messages.
func TestCancelledRequestStillDelivers(t *testing.T) {
	f := newFakes()
	ctx, cancel := context.WithCancel(context.Background())
	f.cancelInSend = cancel
	res, err := f.service().Execute(ctx, batchCmd())
	if err != nil {
		t.Fatal(err)
	}
	if len(f.scheduled) != 1 || f.scheduled[0][0].ServerID != res.Items[0].ServerID || f.scheduled[0][0].ServerMsgID != "srv-1" {
		t.Fatalf("scheduled = %+v, want the committed message once", f.scheduled)
	}
	if it := res.Items[0]; it.ClientMsgID != "c-1" || it.ServerMsgID != "srv-1" || res.ConvID != 5 || it.ServerID != 1 || it.TS != 1762230000123 {
		t.Fatalf("result = %+v", res)
	}
}

// The order of the checks is part of the contract: each failure must happen before the next
// check can cost anything.
func TestSendOrderOfChecks(t *testing.T) {
	att := &chat.Attachment{MediaID: "m-1", Name: "a.txt"}
	cases := []struct {
		name     string
		setup    func(*sendFakes, *appchat.SendBatchCommand)
		want     error
		wantItem string // the first item's status when want is nil
		never    []string
		wantHit  []string
	}{
		{"a membership error is retry",
			func(f *sendFakes, c *appchat.SendBatchCommand) { f.memberErr = errors.New("db down") },
			appchat.ErrRetry, "", []string{"mode", "append"}, nil},
		{"a mode error is retry",
			func(f *sendFakes, c *appchat.SendBatchCommand) {
				f.modeErr = errors.New("db down")
				c.Items[0].Attachment = att
			},
			appchat.ErrRetry, "", []string{"attachment", "epoch", "append"}, []string{"mode"}},
		{"plaintext into an encrypted conversation rejects the whole batch",
			func(f *sendFakes, c *appchat.SendBatchCommand) { f.modeOn = true; c.Items[0].Attachment = att },
			nil, "rejected/bad_request", []string{"attachment", "epoch", "append"}, nil},
		{"sealed skips the mode lookup",
			func(f *sendFakes, c *appchat.SendBatchCommand) {
				f.modeOn = true
				c.Items[0].Body = ""
				c.Items[0].Sealed = []byte{1}
			},
			nil, "ok", []string{"mode"}, []string{"append", "schedule"}},
		{"a recall skips the mode lookup",
			func(f *sendFakes, c *appchat.SendBatchCommand) {
				f.modeOn = true
				c.Items[0].Kind = "recall"
				c.Items[0].Body = ""
			},
			nil, "ok", []string{"mode"}, []string{"append"}},
		{"an unusable attachment on the only item fails before any ownership call",
			func(f *sendFakes, c *appchat.SendBatchCommand) {
				f.attErr = map[string]error{"m-1": appchat.ErrAttachmentUnusable}
				c.Items[0].Attachment = att
			},
			nil, "rejected/attachment_unusable", []string{"epoch", "owner", "append"}, nil},
		{"any other attachment error is retry",
			func(f *sendFakes, c *appchat.SendBatchCommand) {
				f.attErr = map[string]error{"m-1": errors.New("db down")}
				c.Items[0].Attachment = att
			},
			appchat.ErrRetry, "", []string{"epoch", "append"}, nil},
		{"a lost lease that Redis still names is retry, never a guess",
			func(f *sendFakes, c *appchat.SendBatchCommand) {
				f.mine = 0
				f.ownerFound, f.owner = true, conversation.Owner{Node: "core-1", Addr: "x", Epoch: 3}
			},
			appchat.ErrRetry, "", []string{"acquire", "forward", "append"}, nil},
		{"an unowned partition is acquired",
			func(f *sendFakes, c *appchat.SendBatchCommand) { f.mine = 0 },
			nil, "ok", []string{"forward"}, []string{"acquire", "append"}},
		{"an acquire that does not win is retry",
			func(f *sendFakes, c *appchat.SendBatchCommand) { f.mine = 0; f.acquireOK = false },
			appchat.ErrRetry, "", []string{"append"}, []string{"acquire"}},
		{"a disabled sender rejects every item",
			func(f *sendFakes, c *appchat.SendBatchCommand) { f.appendErr = chat.ErrUserDisabled },
			nil, "rejected/user_disabled", []string{"schedule"}, []string{"append"}},
		{"a revoked device rejects every item",
			func(f *sendFakes, c *appchat.SendBatchCommand) { f.appendErr = chat.ErrDeviceRevoked },
			nil, "rejected/device_revoked", []string{"schedule"}, []string{"append"}},
		{"any other append error is the caller's retry",
			func(f *sendFakes, c *appchat.SendBatchCommand) { f.appendErr = errors.New("tx failed") },
			errors.New("tx failed"), "", []string{"schedule"}, []string{"append"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakes()
			cmd := batchCmd()
			tc.setup(f, &cmd)
			res, err := f.service().Execute(context.Background(), cmd)
			switch {
			case tc.want == nil && err != nil:
				t.Fatalf("err = %v, want none (calls %v)", err, f.calls)
			case tc.want != nil && err == nil:
				t.Fatalf("err = nil, want %v (calls %v)", tc.want, f.calls)
			case tc.want != nil && !errors.Is(err, tc.want) && err.Error() != tc.want.Error():
				t.Fatalf("err = %v, want %v (calls %v)", err, tc.want, f.calls)
			case tc.want == nil:
				wantStatuses(t, res, tc.wantItem)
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

// The server's version of the attachment is what gets stored, and the caller identity, the
// batch's conversation and the lease epoch are stamped on every message here, not trusted from
// the request body.
func TestSendStampsCallerAndServerAttachment(t *testing.T) {
	f := newFakes()
	cmd := batchCmd("a", "b")
	cmd.Items[0].SenderUser, cmd.Items[1].ConvID = "mallory", 99
	cmd.Items[0].Attachment = &chat.Attachment{MediaID: "m-1", Name: "client-name"}
	if _, err := f.service().Execute(context.Background(), cmd); err != nil {
		t.Fatal(err)
	}
	got := f.appended[0]
	for i, m := range got {
		if m.SenderUser != "alice" || m.SenderDevice != "phone" || m.ConvID != 5 || m.Epoch != 7 {
			t.Fatalf("appended[%d] = %+v", i, m)
		}
	}
	if got[0].Attachment == nil || got[0].Attachment.Name != "server-name" {
		t.Fatalf("attachment = %+v, want the server's", got[0].Attachment)
	}
}

// An epoch fence means this core lost the partition without noticing: heal the lease table from
// what Postgres saw, then tell the client to retry (it will land on the new owner).
func TestFencedHealsAndRetries(t *testing.T) {
	f := newFakes()
	f.appendErr = conversation.ErrFenced
	f.pgEpoch = 11
	_, err := f.service().Execute(context.Background(), batchCmd())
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
