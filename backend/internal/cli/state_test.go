package cli

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"

	"github.com/huydang/backend/internal/contract/proto"
	"testing"
)

// TestApplyVerdicts pins the client's three cases for an incoming seq: the next one (show
// it), an old one (a redelivery; drop it), or a jump (we missed something; SYNC).
func TestApplyVerdicts(t *testing.T) {
	st, err := LoadState(filepath.Join(t.TempDir(), "s.json"))
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		seq  int64
		want Verdict
	}{{1, Next}, {1, Duplicate}, {2, Next}, {5, Gap}, {3, Next}}
	for _, c := range cases {
		if got := st.Apply(1, c.seq); got != c.want {
			t.Fatalf("Apply(seq %d) = %v, want %v", c.seq, got, c.want)
		}
	}
	if st.Cursor(1) != 3 {
		t.Fatalf("cursor = %d, want 3 (a gap must not advance it)", st.Cursor(1))
	}
}

// TestSaveLoad: the sync cursor survives a restart, which is what makes reconnect a small
// SYNC instead of downloading the whole history again.
func TestSaveLoad(t *testing.T) {
	path := filepath.Join(t.TempDir(), "s.json")
	st, _ := LoadState(path)
	st.Apply(7, 1)
	st.Apply(7, 2)
	if err := st.Save(); err != nil {
		t.Fatal(err)
	}
	again, err := LoadState(path)
	if err != nil {
		t.Fatal(err)
	}
	if again.Cursor(7) != 2 {
		t.Fatalf("cursor after reload = %d, want 2", again.Cursor(7))
	}
}

// TestOutboxHeadsPerConv: the outbox is FIFO per conversation. Heads returns the oldest
// unsent message of each conversation, in the order those conversations were first used.
func TestOutboxHeadsPerConv(t *testing.T) {
	st, _ := LoadState(filepath.Join(t.TempDir(), "s.json"))
	st.Enqueue(proto.SendMsg{ConvID: 1, ClientMsgID: "a"})
	st.Enqueue(proto.SendMsg{ConvID: 2, ClientMsgID: "b"})
	st.Enqueue(proto.SendMsg{ConvID: 1, ClientMsgID: "c"})

	if h, ok := st.Head(1); !ok || h.ClientMsgID != "a" {
		t.Fatalf("Head(1) = %+v %v, want a", h, ok)
	}
	if !st.Ack("a") {
		t.Fatal("Ack(a) = false")
	}
	if st.Ack("a") {
		t.Fatal("second Ack(a) should report nothing removed")
	}
	if h, _ := st.Head(1); h.ClientMsgID != "c" {
		t.Fatalf("after ack, Head(1) = %+v, want c", h)
	}
	if convs := st.PendingConvs(); len(convs) != 2 || convs[0] != 2 || convs[1] != 1 {
		t.Fatalf("PendingConvs = %v, want [2 1]", convs)
	}
}

// TestOutboxSurvivesRestart: the whole point of persisting it. Quit with a pending message,
// start again, and it is still there with the SAME client_msg_id (so a resend is deduped).
func TestOutboxSurvivesRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "s.json")
	st, _ := LoadState(path)
	st.Enqueue(proto.SendMsg{ConvID: 1, ClientMsgID: "keep-me", Body: "hi"})
	if err := st.Save(); err != nil {
		t.Fatal(err)
	}
	again, _ := LoadState(path)
	if h, ok := again.Head(1); !ok || h.ClientMsgID != "keep-me" || h.Body != "hi" {
		t.Fatalf("after reload Head(1) = %+v %v", h, ok)
	}
}

// TestSaveFsyncsBeforeAndAfterRename (ZL-M7 A1, handbook ch05): rename alone only orders the
// directory entry; without fsync a power cut after Save can leave an empty or old file, and the
// message the UI already showed as pending is gone. The order must be: fsync the temp file,
// rename it over the old one, fsync the directory so the rename itself is durable.
func TestSaveFsyncsBeforeAndAfterRename(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "s.json")
	var synced []string
	defer func(old func(*os.File) error) { syncFile = old }(syncFile)
	syncFile = func(f *os.File) error {
		synced = append(synced, f.Name())
		return f.Sync()
	}
	st, _ := LoadState(path)
	if err := st.Save(); err != nil {
		t.Fatal(err)
	}
	want := []string{path + ".tmp", dir}
	if !slices.Equal(synced, want) {
		t.Fatalf("fsync calls = %v, want %v", synced, want)
	}
}

// TestSaveKeepsOldFileWhenFsyncFails: a failed fsync means the new bytes may not be on disk, so
// Save must not rename them over a file that is known to be good.
func TestSaveKeepsOldFileWhenFsyncFails(t *testing.T) {
	path := filepath.Join(t.TempDir(), "s.json")
	st, _ := LoadState(path)
	st.Apply(7, 1)
	if err := st.Save(); err != nil {
		t.Fatal(err)
	}
	defer func(old func(*os.File) error) { syncFile = old }(syncFile)
	syncFile = func(*os.File) error { return errors.New("disk full") }
	st.Apply(7, 2)
	if err := st.Save(); err == nil {
		t.Fatal("Save succeeded although fsync failed")
	}
	again, err := LoadState(path)
	if err != nil {
		t.Fatal(err)
	}
	if again.Cursor(7) != 1 {
		t.Fatalf("cursor on disk = %d, want 1 (the last durable save)", again.Cursor(7))
	}
}

// TestDialOrderRing (ZL-M7 A11): with --cs-pick ring every device has one stable home CS and
// the full list as fallback; without it the order is exactly what the user typed.
func TestDialOrderRing(t *testing.T) {
	addrs := []string{"a:1", "b:1", "c:1"}
	if got := dialOrder(Options{Addrs: addrs}); !slices.Equal(got, addrs) {
		t.Fatalf("default order = %v, want as given", got)
	}
	o := Options{Addrs: addrs, RingPick: true, User: "alice", Device: "phone"}
	first, again := dialOrder(o), dialOrder(o)
	if !slices.Equal(first, again) || len(first) != 3 {
		t.Fatalf("ring order not stable or incomplete: %v / %v", first, again)
	}
	homes := map[string]bool{}
	for i := range 50 {
		homes[dialOrder(Options{Addrs: addrs, RingPick: true, User: fmt.Sprint("u", i), Device: "d"})[0]] = true
	}
	if len(homes) != 3 {
		t.Fatalf("50 users landed on %d CS nodes, want all 3 used", len(homes))
	}
}

// TestSaveLazySkipsFsync: cursor and ACK updates use SaveLazy, which must still replace the file
// atomically and must NOT fsync (that is the whole point: one fsync per delivered message made a
// burst crawl at disk-flush speed).
func TestSaveLazySkipsFsync(t *testing.T) {
	path := filepath.Join(t.TempDir(), "s.json")
	defer func(old func(*os.File) error) { syncFile = old }(syncFile)
	calls := 0
	syncFile = func(f *os.File) error { calls++; return f.Sync() }
	st, _ := LoadState(path)
	st.Apply(7, 1)
	if err := st.SaveLazy(); err != nil {
		t.Fatal(err)
	}
	if calls != 0 {
		t.Fatalf("SaveLazy fsynced %d times, want 0", calls)
	}
	again, _ := LoadState(path)
	if again.Cursor(7) != 1 {
		t.Fatalf("cursor after SaveLazy = %d, want 1", again.Cursor(7))
	}
}
