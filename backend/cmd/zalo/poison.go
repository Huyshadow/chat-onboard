package main

import (
	"context"
	"fmt"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/bus"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/store"
	"github.com/twmb/franz-go/pkg/kgo"
)

// poison writes a record for a conversation with no members (default 17, which shares
// partition 1 with conv 1) so drill 7 can watch it go to the DLQ while conv 1 keeps flowing.
func (k kafkaEnv) poison(ctx context.Context, arg string) error {
	conv := int64(17)
	if arg != "" {
		n, err := strconv.ParseInt(arg, 10, 64)
		if err != nil {
			return fmt.Errorf("poison: conv %q is not a number", arg)
		}
		conv = n
	}
	if err := k.checkPoisonTarget(ctx, conv); err != nil {
		return err
	}
	cl, err := kgo.NewClient(kgo.SeedBrokers(k.brokers...), kgo.RecordPartitioner(kgo.ManualPartitioner()))
	if err != nil {
		return err
	}
	defer cl.Close()
	r, err := bus.Record(k.topics, proto.Message{ConvID: conv, Seq: 1, ServerMsgID: uuid.NewString(),
		Sender: "mallory", SenderDevice: "drill", Body: "poison drill", TS: time.Now().UnixMilli()})
	if err != nil {
		return err
	}
	if err := cl.ProduceSync(ctx, r).FirstErr(); err != nil {
		return err
	}
	fmt.Printf("poison record for conv %d written to %s p%d\n", conv, r.Topic, r.Partition)
	return nil
}

// checkPoisonTarget opens the store and refuses conv if anyone is in it.
func (k kafkaEnv) checkPoisonTarget(ctx context.Context, conv int64) error {
	st, err := store.Open(ctx, pgURL())
	if err != nil {
		return fmt.Errorf("poison: can't check conv %d's members: %w", conv, err)
	}
	defer st.Close()
	return refuseRealConv(ctx, st, conv)
}

// refuseRealConv returns an error if conv has members. The poison record is a fake message
// from "mallory"; in a real chat the delivery consumer would hand it to real devices instead
// of parking it in the DLQ.
func refuseRealConv(ctx context.Context, members bus.MemberLister, conv int64) error {
	users, err := members.Members(ctx, conv)
	if err != nil {
		return fmt.Errorf("poison: can't check conv %d's members: %w", conv, err)
	}
	if len(users) > 0 {
		return fmt.Errorf("poison: refusing conv %d: it has members %v, so the fake message would reach real devices; pick a conversation with no members", conv, users)
	}
	return nil
}
