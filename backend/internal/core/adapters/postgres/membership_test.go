package postgres

import (
	"context"
	"testing"
)

// TestHistoryAndMembers checks the two read paths: history pages below a server_id, newest first,
// and membership.
func TestHistoryAndMembers(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	for i, id := range []string{"a", "b", "c"} {
		if _, _, err := st.Save(ctx, msg(id), int64(i+1), nil); err != nil {
			t.Fatal(err)
		}
	}
	got, _, err := st.History(ctx, 1, 3, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].ServerID != 2 || got[1].ServerID != 1 {
		t.Fatalf("history below 3 = %+v, want server_id 2,1", got)
	}
	ok, _ := st.IsMember(ctx, 1, "bob")
	notOK, _ := st.IsMember(ctx, 1, "carol")
	if !ok || notOK {
		t.Fatalf("IsMember bob=%v carol=%v, want true false", ok, notOK)
	}
	members, _ := st.Members(ctx, 2)
	if len(members) != 3 {
		t.Fatalf("members of conv 2 = %v, want 3", members)
	}
}
