package chat

import (
	"encoding/json"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/reaction"
)

func TestReactAckBatchUsesOpSequences(t *testing.T) {
	ops := []proto.ReactOp{{ClientReactID: "add"}, {ClientReactID: "replay"}, {ClientReactID: "over-cap"}}
	res := appreaction.BatchResult{
		Status: appreaction.StatusOK,
		Ops: []reaction.OpResult{
			{ClientReactID: "add", Seq: 12289, Status: reaction.StatusOK},
			{ClientReactID: "replay", Seq: 8193, Status: reaction.StatusOK},
			{ClientReactID: "over-cap", Status: reaction.StatusRejected, Code: reaction.CodeLimit},
		},
		Rejected: []reaction.Rejected{{ClientReactID: "over-cap", Code: reaction.CodeLimit}},
	}
	data, err := json.Marshal(ReactAckBatchToContract(7, ops, res))
	if err != nil {
		t.Fatal(err)
	}
	want := `{"conv":7,"ids":["add","replay","over-cap"],"status":"OK","seqs":[{"client_react_id":"add","seq":12289},{"client_react_id":"replay","seq":8193}],"rejected":[{"client_react_id":"over-cap","code":"limit"}]}`
	if string(data) != want {
		t.Fatalf("ACK = %s, want %s", data, want)
	}
}

func TestReactClearPassesAmountHint(t *testing.T) {
	var in proto.ReactBatchMsg
	if err := json.Unmarshal([]byte(`{"conv":7,"ops":[{"client_react_id":"clear","msg":1,"op":"clear","emoji":"heart","amount":3}]}`), &in); err != nil {
		t.Fatal(err)
	}

	items, ok := reactOpsToDomain(in.Ops)
	if !ok || len(items) != 1 || items[0].Amount != 3 {
		t.Fatalf("domain items = %+v, want amount hint 3", items)
	}
}
