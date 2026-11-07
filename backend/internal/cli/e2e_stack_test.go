package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/client/adapters/cryptosession"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/testenv"
	"github.com/redis/go-redis/v9"
)

// e2eStack is one real core (chat API + /keys) on a fresh database, without a CS: the tests
// call the core the way a CS would.
type e2eStack struct {
	url      string
	mediaDir string
	st       *postgres.Pool
	rdb      *redis.Client
	reg      *csredis.Presence
}

// startE2E starts the core.
func startE2E(t *testing.T) e2eStack {
	t.Helper()
	ctx := context.Background()
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	rdb := testenv.Redis(t)
	reg := csredis.NewPresence(rdb)
	seq := appchat.NewSequencer(postgres.NewMessages(st))
	leases := corewire.RedisLeases(rdb, "core-1", "http://unused", seq.Forget)
	leases.Tick(ctx)
	rt := corewire.New(corewire.Config{Node: "core-1", Addr: "http://unused", Store: st, Seq: seq, Leases: leases,
		Redis: rdb})
	mux := http.NewServeMux()
	mux.Handle("/", rt.Handler())
	mux.Handle("/keys/", corewire.NewKeys(corewire.KeysConfig{Store: st}))
	dir := t.TempDir()
	mh := corewire.NewMedia(corewire.MediaConfig{Store: st, Dir: dir})
	mux.Handle("/media", mh)
	mux.Handle("/media/", mh)
	srv := httptest.NewServer(mux)
	t.Cleanup(func() { srv.Close(); rt.Wait() })
	return e2eStack{url: srv.URL, mediaDir: dir, st: st, rdb: rdb, reg: reg}
}

// device creates (and publishes) one device's Crypto, with its files in a temp dir.
func (s e2eStack) device(t *testing.T, user, dev string) *cryptosession.Crypto {
	t.Helper()
	c, err := cryptosession.NewCrypto(context.Background(), s.url, user, dev, "", filepath.Join(t.TempDir(), user+"-"+dev+".json"))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// sync returns every message of conv as user sees it.
func (s e2eStack) sync(t *testing.T, user string, conv int64) []proto.Message {
	t.Helper()
	var page proto.SyncResultMsg
	s.post(t, "/sync", user, "any", proto.SyncMsg{ConvID: conv}, &page)
	return page.Messages
}

// post calls the core like a CS would.
func (s e2eStack) post(t *testing.T, path, user, device string, in, out any) int {
	t.Helper()
	body, _ := json.Marshal(in)
	req, _ := http.NewRequest(http.MethodPost, s.url+path, bytes.NewReader(body))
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
