// Package filesystem keeps the client's state file: the sync cursors, the outbox and the
// device-sequence counters of one device, in one JSON file that is replaced atomically.
package filesystem

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
)

// StateStore is the application.StateStore backed by one JSON file.
type StateStore struct{ path string }

var _ application.StateStore = (*StateStore)(nil)

// NewFileStateStore stores a device's state at path.
func NewFileStateStore(path string) *StateStore { return &StateStore{path: path} }

// stateFile is the on-disk shape, private to this adapter. The outbox reuses proto.SendMsg as its
// codec so the bytes are identical to the ones the pre-extraction client wrote.
type stateFile struct {
	Cursors map[int64]int64 `json:"cursors"`
	Outbox  []proto.SendMsg `json:"outbox"`
	DevSeqs map[int64]int64 `json:"dev_seqs"`      // conv → last dev_seq handed out in this incarnation
	Inc     string          `json:"inc"`           // this state file's incarnation (random, never reused)
	Pts     int64           `json:"pts,omitempty"` // v5: this device's position in its user's update log
}

// Load reads the state file. A missing file is an empty snapshot, not an error: the caller starts
// a new incarnation.
func (s *StateStore) Load() (application.StateSnapshot, error) {
	b, err := os.ReadFile(s.path)
	if errors.Is(err, fs.ErrNotExist) {
		return application.StateSnapshot{}, nil
	}
	if err != nil {
		return application.StateSnapshot{}, err
	}
	var f stateFile
	if err := json.Unmarshal(b, &f); err != nil {
		return application.StateSnapshot{}, err
	}
	return fromFile(f), nil
}

// Save writes the snapshot durably: temp file, fsync, rename, fsync of the directory.
func (s *StateStore) Save(snap application.StateSnapshot) error {
	b, err := json.Marshal(toFile(snap))
	if err != nil {
		return err
	}
	return saveDurably(s.path, b, 0o600)
}

// SaveLazy writes the snapshot atomically but without either fsync.
func (s *StateStore) SaveLazy(snap application.StateSnapshot) error {
	b, err := json.Marshal(toFile(snap))
	if err != nil {
		return err
	}
	return saveAtomic(s.path, b, 0o600, false)
}

// WriteFileDurably replaces path with b the way Save does (temp, fsync, rename, fsync of the
// directory). The key file in client/adapters/cryptosession uses it: both files must survive a
// power cut the same way.
func WriteFileDurably(path string, b []byte, perm os.FileMode) error {
	return saveDurably(path, b, perm)
}

func toFile(snap application.StateSnapshot) stateFile {
	f := stateFile{Cursors: snap.Cursors, DevSeqs: snap.DevSeqs, Inc: snap.Inc, Pts: snap.Pts}
	if snap.Outbox != nil { // keep nil ("outbox":null) apart from empty ("outbox":[])
		f.Outbox = make([]proto.SendMsg, len(snap.Outbox))
		for i, m := range snap.Outbox {
			f.Outbox[i] = proto.SendMsg{ConvID: m.ConvID, ClientMsgID: m.ClientMsgID, Body: m.Body, DevSeq: m.DevSeq, Inc: m.Inc,
				Attachment: toWireAttachment(m.Attachment), Kind: m.Kind, RefSeq: m.RefSeq, Sealed: m.Sealed}
		}
	}
	return f
}

func fromFile(f stateFile) application.StateSnapshot {
	snap := application.StateSnapshot{Cursors: f.Cursors, DevSeqs: f.DevSeqs, Inc: f.Inc, Pts: f.Pts}
	if f.Outbox != nil {
		snap.Outbox = make([]application.PendingMessage, len(f.Outbox))
		for i, m := range f.Outbox {
			snap.Outbox[i] = application.PendingMessage{ConvID: m.ConvID, ClientMsgID: m.ClientMsgID, Body: m.Body, DevSeq: m.DevSeq, Inc: m.Inc,
				Attachment: fromWireAttachment(m.Attachment), Kind: m.Kind, RefSeq: m.RefSeq, Sealed: m.Sealed}
		}
	}
	return snap
}

func toWireAttachment(a *chat.Attachment) *proto.Attachment {
	if a == nil {
		return nil
	}
	return &proto.Attachment{MediaID: a.MediaID, Name: a.Name, Size: a.Size, Mime: a.Mime, SHA256: a.SHA256}
}

func fromWireAttachment(a *proto.Attachment) *chat.Attachment {
	if a == nil {
		return nil
	}
	return &chat.Attachment{MediaID: a.MediaID, Name: a.Name, Size: a.Size, Mime: a.Mime, SHA256: a.SHA256}
}

// syncFile is the fsync Save uses; a test swaps it to see the order of calls or to fail one.
var syncFile = func(f *os.File) error { return f.Sync() }

// saveDurably replaces path with b: write temp → fsync → rename → fsync the directory. The mode
// is 0600 since ZL-M7: the state file holds the outbox (with E2EE ciphertext) and the key file
// holds private keys, neither of which other users on the machine should read.
func saveDurably(path string, b []byte, perm os.FileMode) error {
	return saveAtomic(path, b, perm, true)
}

// saveAtomic is the temp + rename replacement, with both fsyncs when durable.
func saveAtomic(path string, b []byte, perm os.FileMode, durable bool) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := writeSynced(tmp, b, perm, durable); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	if !durable {
		return nil
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return syncFile(d)
}

// writeSynced writes b to path, fsyncing it before closing when durable.
func writeSynced(path string, b []byte, perm os.FileMode, durable bool) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, perm)
	if err != nil {
		return err
	}
	if _, err := f.Write(b); err != nil {
		f.Close()
		return err
	}
	if durable {
		if err := syncFile(f); err != nil {
			f.Close()
			return err
		}
	}
	return f.Close()
}
