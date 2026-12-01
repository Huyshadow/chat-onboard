package postgres

import (
	"context"
	"testing"
)

// TestRangeAndMembers checks the two read paths: SYNC pages in seq order, and membership.
func TestRangeAndMembers(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	for i, id := range []string{"a", "b", "c"} {
		if _, _, err := st.Append(ctx, msg(int64(i+1), 1, id)); err != nil {
			t.Fatal(err)
		}
	}
	got, err := st.Range(ctx, 1, 1, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].ServerID != 2 || got[1].ServerID != 3 {
		t.Fatalf("range from 1 = %+v, want seq 2,3", got)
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
