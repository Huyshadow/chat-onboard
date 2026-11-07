package filesystem

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	appclient "github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/domain/chat"
)

// load opens the state at path the way the client does.
func load(t testing.TB, path string) *appclient.State {
	t.Helper()
	st, err := appclient.LoadState(NewFileStateStore(path))
	if err != nil {
		t.Fatal(err)
	}
	return st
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
	st := load(t, path)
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
	st := load(t, path)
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
	again := load(t, path)
	if again.Cursor(7) != 1 {
		t.Fatalf("cursor on disk = %d, want 1 (the last durable save)", again.Cursor(7))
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
	st := load(t, path)
	st.Apply(7, 1)
	if err := st.SaveLazy(); err != nil {
		t.Fatal(err)
	}
	if calls != 0 {
		t.Fatalf("SaveLazy fsynced %d times, want 0", calls)
	}
	again := load(t, path)
	if again.Cursor(7) != 1 {
		t.Fatalf("cursor after SaveLazy = %d, want 1", again.Cursor(7))
	}
}

const fixtures = "../../../../docs/qa/fixtures/clean-architecture"

// legacyFixedInc replaces the freshly generated incarnation in the legacy-upgrade golden: the
// golden was produced by the pre-extraction cli.State (see fixtures README), whose random
// incarnation was rewritten to this value.
const legacyFixedInc = "00000000-0000-4000-8000-000000000001"

// TestClientStateFileRoundTrip pins the state file's bytes. Each golden is what the ORIGINAL
// cli.State wrote for the same input (generated once from the untouched legacy code, never from
// this package or a wrapper), so a field, a key order, a null-versus-empty outbox or the file mode
// that drifts here fails against fixed bytes.
func TestClientStateFileRoundTrip(t *testing.T) {
	read := func(parts ...string) []byte {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(append([]string{fixtures}, parts...)...))
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	cases := []struct {
		name, in, golden string
		upgraded         bool // the input has no incarnation: Load starts one and renumbers the outbox
	}{
		{"existing incarnation", "client-state.json", "existing-incarnation.golden.json", false},
		{"legacy file without an incarnation", "legacy-upgrade.in.json", "legacy-upgrade.golden.json", true},
		{"null outbox stays null", "outbox-null.in.json", "outbox-null.golden.json", false},
		{"empty outbox stays empty", "outbox-empty.in.json", "outbox-empty.golden.json", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			in := c.in
			if in != "client-state.json" {
				in = filepath.Join("client-state-goldens", in)
			}
			want := read("client-state-goldens", c.golden)
			for _, durable := range []bool{true, false} {
				path := filepath.Join(t.TempDir(), "state.json")
				if err := os.WriteFile(path, read(in), 0o644); err != nil {
					t.Fatal(err)
				}
				st := load(t, path)
				inc := st.Inc
				if c.upgraded {
					if inc == "" || inc == legacyFixedInc {
						t.Fatalf("upgraded incarnation = %q, want a fresh one", inc)
					}
					if other := load(t, path); other.Inc == inc {
						t.Fatalf("a second load of the same legacy file reused incarnation %q", inc)
					}
					for _, m := range st.Pending(7) {
						if m.Inc != inc {
							t.Fatalf("pending %s has inc %q, want the new incarnation %q", m.ClientMsgID, m.Inc, inc)
						}
					}
				}
				save := st.Save
				if !durable {
					save = st.SaveLazy
				}
				if err := save(); err != nil {
					t.Fatal(err)
				}
				got, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				if c.upgraded {
					got = []byte(strings.ReplaceAll(string(got), inc, legacyFixedInc))
				}
				if string(got) != string(want) {
					t.Fatalf("durable=%v bytes changed:\ngot  %s\nwant %s", durable, got, want)
				}
				info, err := os.Stat(path)
				if err != nil {
					t.Fatal(err)
				}
				if info.Mode().Perm() != 0o600 {
					t.Fatalf("state file mode = %v, want 0600", info.Mode().Perm())
				}
			}
		})
	}
}

// TestSealedNilAndEmptyAreOmitted guards the sealed field: a nil and an empty ciphertext are both
// absent from the file, and a "sealed":"" read from an older file is not written back.
func TestSealedNilAndEmptyAreOmitted(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	store := NewFileStateStore(path)
	snap := appclient.StateSnapshot{Cursors: map[int64]int64{}, DevSeqs: map[int64]int64{1: 2}, Inc: "i",
		Outbox: []appclient.PendingMessage{
			{ConvID: 1, ClientMsgID: "nil", Inc: "i", DevSeq: 1},
			{ConvID: 1, ClientMsgID: "empty", Inc: "i", DevSeq: 2, Sealed: []byte{}},
			{ConvID: 1, ClientMsgID: "sealed", Inc: "i", DevSeq: 3, Sealed: []byte{0, 1}, Attachment: &chat.Attachment{MediaID: "m"}},
		}}
	if err := store.Save(snap); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(path)
	want := `{"cursors":{},"outbox":[{"conv_id":1,"client_msg_id":"nil","body":"","dev_seq":1,"inc":"i"},` +
		`{"conv_id":1,"client_msg_id":"empty","body":"","dev_seq":2,"inc":"i"},` +
		`{"conv_id":1,"client_msg_id":"sealed","body":"","dev_seq":3,"inc":"i","attachment":{"media_id":"m","name":"","size":0,"mime":"","sha256":""},"sealed":"AAE="}],` +
		`"dev_seqs":{"1":2},"inc":"i"}`
	if string(b) != want {
		t.Fatalf("got  %s\nwant %s", b, want)
	}
	back, err := store.Load()
	if err != nil || len(back.Outbox) != 3 || string(back.Outbox[2].Sealed) != "\x00\x01" || back.Outbox[2].Attachment.MediaID != "m" {
		t.Fatalf("reload = %+v, %v", back, err)
	}
}

// TestLegacyClientFileContracts: a dropped or renamed state field must fail before it reaches a
// user's disk. (The key-file half of this contract is in cryptosession.)
func TestLegacyClientFileContracts(t *testing.T) {
	t.Run("client-state.json", func(t *testing.T) {
		fixture, err := os.ReadFile(filepath.Join(fixtures, "client-state.json"))
		if err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(t.TempDir(), "client-state.json")
		if err := os.WriteFile(path, fixture, 0600); err != nil {
			t.Fatal(err)
		}
		if err := load(t, path).SaveLazy(); err != nil {
			t.Fatal(err)
		}
		encoded, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var want, got any
		if err := json.Unmarshal(fixture, &want); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(encoded, &got); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("file fields changed:\ngot %s\nwant %s", encoded, fixture)
		}
	})
}

// TestLegacyStateIsNumbered (finding #2): a state file written by the M1 client has outbox
// entries with dev_seq 0 and no incarnation. Loading it must give them an incarnation and
// number them 1, 2, … in order, so they can't be overtaken by newer numbered messages.
func TestLegacyStateIsNumbered(t *testing.T) {
	path := filepath.Join(t.TempDir(), "old.json")
	os.WriteFile(path, []byte(`{"cursors":{},"outbox":[
		{"conv_id":1,"client_msg_id":"x","body":"first"},
		{"conv_id":1,"client_msg_id":"y","body":"second"}]}`), 0o644)
	st := load(t, path)
	p := st.Pending(1)
	if st.Inc == "" || p[0].DevSeq != 1 || p[1].DevSeq != 2 || p[0].Inc != st.Inc {
		t.Fatalf("inc=%q pending=%+v, want numbered 1,2 under the new incarnation", st.Inc, p)
	}
	if m := st.Enqueue(appclient.PendingMessage{ConvID: 1, ClientMsgID: "z"}); m.DevSeq != 3 {
		t.Fatalf("next dev_seq = %d, want 3", m.DevSeq)
	}
}
