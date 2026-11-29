package tcp

import (
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
)

// TestOldReactsFrameRejected (v9, v1/5): the catalogue frames REACTS and REACTS_RESULT keep their
// numbers (23, 24) but are reserved: the catalogue is HTTP only. Each is answered bad_request, it
// never reaches a core, and the socket stays open.
func TestOldReactsFrameRejected(t *testing.T) {
	st := startStack(t)
	alice := dial(t, st, "alice", "phone")
	for _, typ := range []proto.Type{proto.Reacts, proto.ReactsResult} {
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
