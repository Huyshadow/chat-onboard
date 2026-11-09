package redis

import (
	"context"
	"strings"
	"testing"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/testenv"
)

// TestClaimRefusesDuplicateNode (ZL-M6, audit A4): a second core started with a name already in
// use at another address must refuse to run; the same name at the same address (a quick restart
// after kill -9) must not be blocked by its own previous entry.
func TestClaimRefusesDuplicateNode(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	a := newLeases(rdb, "core-1", "http://127.0.0.1:8001", nil)
	a.Tick(ctx)
	twin := newLeases(rdb, "core-1", "http://127.0.0.1:9999", nil)
	if err := twin.Claim(ctx); err == nil || !strings.Contains(err.Error(), "already used") {
		t.Fatalf("Claim of a used name = %v, want a refusal", err)
	}
	restarted := newLeases(rdb, "core-1", "http://127.0.0.1:8001", nil)
	if err := restarted.Claim(ctx); err != nil {
		t.Fatalf("restart of the same core refused: %v", err)
	}
}

// TestPeerMemberHasTwoFields: the directory entry a core announces is "node|addr" now that there
// is only one delivery mode to announce.
func TestPeerMemberHasTwoFields(t *testing.T) {
	got := member(appchat.Peer{Node: "core-1", Addr: "http://a"})
	if want := "core-1|http://a"; got != want {
		t.Fatalf("member() = %q, want %q", got, want)
	}
}

// TestParsePeerAcceptsOldThreeFieldEntry: a core restarting while Redis still holds an entry a
// pre-removal build wrote ("node|addr|mode") must read it, not fail with "bad peer"; the mode
// field is ignored and the entry expires after one appchat.LeaseTTL.
func TestParsePeerAcceptsOldThreeFieldEntry(t *testing.T) {
	got, err := parsePeer("core-1|http://a|kafka")
	if err != nil {
		t.Fatalf("parsePeer of an old three-field entry: %v", err)
	}
	if want := (appchat.Peer{Node: "core-1", Addr: "http://a"}); got != want {
		t.Fatalf("parsePeer = %+v, want %+v", got, want)
	}
}

// TestParsePeerRejectsMalformedEntries: one field or more than three fields is not a peer.
func TestParsePeerRejectsMalformedEntries(t *testing.T) {
	for _, s := range []string{"core-1", "a|b|c|d"} {
		if _, err := parsePeer(s); err == nil {
			t.Errorf("parsePeer(%q) = nil error, want a rejection", s)
		}
	}
}
