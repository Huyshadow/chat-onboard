package tcp

import (
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
)

// TestReactsCatalogue: a socket gets the published catalogue (the seeded defaults).
func TestReactsCatalogue(t *testing.T) {
	st := startStack(t)
	alice := dial(t, st, "alice", "phone")
	alice.write(proto.Reacts, struct{}{})
	var res proto.ReactsResultMsg
	alice.expect(proto.ReactsResult, &res)
	keys := map[string]proto.ReactMsg{}
	for _, r := range res.Reacts {
		keys[r.ReactKey] = r
	}
	if len(res.Reacts) < 2 || keys["like"].ReactID == "" || keys["heart"].ReactID == "" ||
		keys["like"].StaticPath == "" || len(keys["like"].SHA256) != 64 {
		t.Fatalf("REACTS_RESULT = %+v", res)
	}
}

// TestOldReactFramesRejected (v8): the MR-1 op and event frames keep their numbers but are
// reserved. Each is answered bad_request and the socket stays open.
func TestOldReactFramesRejected(t *testing.T) {
	st := startStack(t)
	alice := dial(t, st, "alice", "phone")
	for _, typ := range []proto.Type{proto.ReactAdd, proto.ReactClear, proto.ReactAck, proto.ReactReject,
		proto.Event, proto.EventSync, proto.EventSyncResult} {
		alice.write(typ, struct{}{})
		var e proto.ErrorMsg
		alice.expect(proto.Error, &e)
		if e.Code != proto.CodeBadRequest {
			t.Fatalf("%s: ERROR %+v, want bad_request", typ, e)
		}
	}
	alice.write(proto.Ping, struct{}{})
	alice.expect(proto.Pong, &struct{}{})
}
