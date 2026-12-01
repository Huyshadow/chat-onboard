package chat_test

import (
	"bytes"
	"context"
	"encoding/json"
	"github.com/huydang/backend/internal/contract/presence"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	"net/http"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/observability/trace"
)

// TestTraceFollowsTheMessage (ZL-M7 A19, handbook ch15 "traces for causality"): a SEND enters a
// core that doesn't own the partition, is forwarded to the owner, committed, and fanned out on
// a detached background context. The trace id the CS started must survive all three hops and
// arrive in the envelope the delivering CS reads, or `grep <trace-id>` would lose the message
// halfway.
func TestTraceFollowsTheMessage(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	_, leases1 := e.startCore(t, "core-1")
	srv2, leases2 := e.startCore(t, "core-2")
	leases1.Tick(ctx)
	leases2.Tick(ctx)
	must(t, e.reg.Register(ctx, "bob", "pc", "cs-9"))
	sub := e.rdb.Subscribe(ctx, presence.DeliveryChannel(e.rdb.Options().DB, "cs-9"))
	defer sub.Close()
	if _, err := sub.Receive(ctx); err != nil {
		t.Fatal(err)
	}

	tp := trace.New()
	body, _ := json.Marshal(proto.SendBatchMsg{ConvID: 1, Items: []proto.SendItem{{ClientMsgID: "t-1", Body: "follow me"}}})
	req, _ := http.NewRequest(http.MethodPost, srv2.URL+"/send_batch", bytes.NewReader(body))
	req.Header.Set(httpchat.HeaderUser, "alice")
	req.Header.Set(httpchat.HeaderDevice, "phone")
	req.Header.Set(trace.Header, tp)
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("send: %v %v", resp, err)
	}
	resp.Body.Close()
	select {
	case m := <-sub.Channel():
		var env proto.Envelope
		must(t, json.Unmarshal([]byte(m.Payload), &env))
		if trace.ID(env.Trace) != trace.ID(tp) {
			t.Fatalf("envelope trace %q, want trace id %s from the CS", env.Trace, trace.ID(tp))
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no DELIVER envelope")
	}
}
