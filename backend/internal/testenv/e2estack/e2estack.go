// Package e2estack starts one real core (chat API, /keys and /media) on a fresh database, without
// a CS, for tests that exercise the client against the real services. The tests call the core the
// way a CS would.
package e2estack

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/client/adapters/cryptosession"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/testenv"
)

// Stack is one running core.
type Stack struct {
	URL      string
	MediaDir string
	St       *postgres.Pool
}

// Start starts the core; it is stopped when the test ends.
func Start(t *testing.T) Stack {
	t.Helper()
	ctx := context.Background()
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	rdb := testenv.Redis(t)
	seq := appchat.NewSequencer(postgres.NewMessages(st))
	leases := corewire.RedisLeases(rdb, "core-1", "http://unused", seq.Forget)
	leases.Tick(ctx)
	rt := corewire.New(corewire.Config{Node: "core-1", Addr: "http://unused", Store: st, Seq: seq, Leases: leases,
		Redis: rdb})
	mux := http.NewServeMux()
	mux.Handle("/", rt.Handler())
	mux.Handle("/keys/", corewire.NewKeys(corewire.KeysConfig{Store: st}))
	dh := corewire.NewDifference(corewire.DifferenceConfig{Store: st, Redis: rdb})
	mux.Handle("/difference", dh)
	mux.Handle("/history", dh)
	dir := t.TempDir()
	mh := corewire.NewMedia(corewire.MediaConfig{Store: st, Dir: dir})
	mux.Handle("/media", mh)
	mux.Handle("/media/", mh)
	srv := httptest.NewServer(mux)
	t.Cleanup(func() { srv.Close(); rt.Wait() })
	return Stack{URL: srv.URL, MediaDir: dir, St: st}
}

// Device creates (and publishes) one device's Crypto, with its files in a temp dir.
func (s Stack) Device(t *testing.T, user, dev string) *cryptosession.Crypto {
	t.Helper()
	c, err := cryptosession.NewCrypto(context.Background(), s.URL, user, dev, "", filepath.Join(t.TempDir(), user+"-"+dev+".json"))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// History returns the newest page (up to 50) of conv as user sees it, oldest first.
func (s Stack) History(t *testing.T, user string, conv int64) []proto.Message {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("%s/history?conv_id=%d", s.URL, conv), nil)
	req.Header.Set(proto.HeaderUser, user)
	req.Header.Set(proto.HeaderDevice, "any")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var page proto.HistoryResult
	if resp.StatusCode != http.StatusOK || json.NewDecoder(resp.Body).Decode(&page) != nil {
		t.Fatalf("history of conv %d for %s: HTTP %d", conv, user, resp.StatusCode)
	}
	return page.Messages
}

// Post calls the core like a CS would.
func (s Stack) Post(t *testing.T, path, user, device string, in, out any) int {
	t.Helper()
	body, _ := json.Marshal(in)
	req, _ := http.NewRequest(http.MethodPost, s.URL+path, bytes.NewReader(body))
	req.Header.Set(proto.HeaderUser, user)
	req.Header.Set(proto.HeaderDevice, device)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if out != nil && resp.StatusCode < 300 {
		json.NewDecoder(resp.Body).Decode(out)
	}
	return resp.StatusCode
}

// AsChat maps a message as the core serves it to the domain message the client adapters open.
func AsChat(m proto.Message) chat.Message {
	out := chat.Message{ConvID: m.ConvID, ServerID: m.ServerID, ServerMsgID: m.ServerMsgID, Sender: m.Sender, SenderDevice: m.SenderDevice,
		Body: m.Body, TS: m.TS, Kind: m.Kind, RefSeq: m.RefSeq, Recalled: m.Recalled, Sealed: m.Sealed}
	if m.Attachment != nil {
		out.Attachment = &chat.Attachment{MediaID: m.Attachment.MediaID, Name: m.Attachment.Name, Size: m.Attachment.Size, Mime: m.Attachment.Mime, SHA256: m.Attachment.SHA256}
	}
	return out
}
