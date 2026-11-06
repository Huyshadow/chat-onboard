package postgres

import (
	"context"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/testenv"
)

// fixture is one test's pool on a freshly reset database plus the Conversation Log over it, so a
// test reads like the store test it came from: st.Append, st.MaxSeq, st.PartitionEpoch.
type fixture struct {
	*Pool
	*Messages
}

// open gives each test a Pool on a freshly reset database.
func open(t *testing.T) fixture {
	t.Helper()
	pool, err := Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return fixture{Pool: pool, Messages: NewMessages(pool)}
}

// msg builds a NewMessage for conv 1 / partition 1 from alice's phone.
func msg(seq, epoch int64, clientID string) chat.NewMessage {
	return chat.NewMessage{ConvID: 1, Seq: seq, Epoch: epoch, Partition: 1,
		SenderUser: "alice", SenderDevice: "phone", ClientMsgID: clientID, Body: "hi"}
}

// dmsg is msg with a per-device sequence number.
func dmsg(seq, devSeq int64, clientID string) chat.NewMessage {
	m := msg(seq, 1, clientID)
	m.DevSeq = devSeq
	return m
}

// recall builds alice's (phone) recall of seq ref in conv 1, to be stored at seq.
func recall(seq, ref int64, clientID string) chat.NewMessage {
	m := msg(seq, 1, clientID)
	m.Body, m.Kind, m.RefSeq = "", proto.KindRecall, ref
	return m
}

// must fails the test on error.
func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
