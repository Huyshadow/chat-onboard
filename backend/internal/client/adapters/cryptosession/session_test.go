package cryptosession

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/client/adapters/e2ee"
	clienthttp "github.com/huydang/backend/internal/client/adapters/http"
	"github.com/huydang/backend/internal/contract/proto"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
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
	dh := corewire.NewDifference(corewire.DifferenceConfig{Store: st, Redis: rdb})
	mux.Handle("/difference", dh)
	mux.Handle("/history", dh)
	dir := t.TempDir()
	mh := corewire.NewMedia(corewire.MediaConfig{Store: st, Dir: dir})
	mux.Handle("/media", mh)
	mux.Handle("/media/", mh)
	srv := httptest.NewServer(mux)
	t.Cleanup(func() { srv.Close(); rt.Wait() })
	return e2eStack{url: srv.URL, mediaDir: dir, st: st, rdb: rdb, reg: reg}
}

// device creates (and publishes) one device's Crypto, with its files in a temp dir.
func (s e2eStack) device(t *testing.T, user, dev string) *Crypto {
	t.Helper()
	c, err := NewCrypto(context.Background(), s.url, user, dev, "", filepath.Join(t.TempDir(), user+"-"+dev+".json"))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// send seals text as c and SENDs it through the core, returning the ACKed seq.
func (s e2eStack) send(t *testing.T, c *Crypto, conv int64, id, text string) int64 {
	t.Helper()
	sealed, err := c.Seal(context.Background(), conv, []byte(text))
	if err != nil {
		t.Fatal(err)
	}
	var ack proto.AckBatchMsg
	in := proto.SendBatchMsg{ConvID: conv, Items: []proto.SendItem{{ClientMsgID: id, Sealed: sealed}}}
	if code := s.post(t, "/send_batch", c.user, c.device, in, &ack); code != http.StatusOK || len(ack.Items) != 1 || ack.Items[0].Status != proto.AckOK {
		t.Fatalf("send %s = %d %+v", id, code, ack)
	}
	return ack.Items[0].ServerID
}

// sync returns the newest page (up to 50) of conv as user sees it, from GET /history.
func (s e2eStack) sync(t *testing.T, user string, conv int64) []proto.Message {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, s.url+"/history?conv_id="+strconv.FormatInt(conv, 10), nil)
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

// asChat maps a message as the core serves it to the domain message the adapter opens.
func asChat(m proto.Message) chat.Message {
	out := chat.Message{ConvID: m.ConvID, ServerID: m.ServerID, ServerMsgID: m.ServerMsgID, Sender: m.Sender, SenderDevice: m.SenderDevice,
		Body: m.Body, TS: m.TS, Kind: m.Kind, RefSeq: m.RefSeq, Recalled: m.Recalled, Sealed: m.Sealed}
	if m.Attachment != nil {
		out.Attachment = &chat.Attachment{MediaID: m.Attachment.MediaID, Name: m.Attachment.Name, Size: m.Attachment.Size, Mime: m.Attachment.Mime, SHA256: m.Attachment.SHA256}
	}
	return out
}

// open decrypts m as c, failing the test on error.
func open(t *testing.T, c *Crypto, m proto.Message) string {
	t.Helper()
	pt, err := c.Open(context.Background(), asChat(m))
	if err != nil {
		t.Fatalf("%s/%s can't open #%d: %v", c.user, c.device, m.ServerID, err)
	}
	return string(pt)
}

// TestE2EEDelivers (ZL-M7 E3): alice's phone encrypts for conv 1; bob's PC, which has never
// talked to alice, opens a pairwise session from her X3DH initial message in the mailbox, gets
// her sender key, and reads the message. Her own laptop can read it too.
func TestE2EEDelivers(t *testing.T) {
	s := startE2E(t)
	s.st.EnableE2EE(context.Background(), 1)
	bob := s.device(t, "bob", "pc")
	laptop := s.device(t, "alice", "laptop")
	alice := s.device(t, "alice", "phone")
	s.send(t, alice, 1, "m-1", "tối nay ăn phở nhé")
	msgs := s.sync(t, "bob", 1)
	if len(msgs) != 1 || msgs[0].Body != "" {
		t.Fatalf("stored message = %+v, want an empty body", msgs)
	}
	for _, c := range []*Crypto{bob, laptop} {
		if got := open(t, c, msgs[0]); got != "tối nay ăn phở nhé" {
			t.Fatalf("%s read %q", c.device, got)
		}
	}
}

// TestServerNeverSeesPlaintext (ZL-M7 E3, the point of the milestone): a canary sent in an E2EE
// conversation must appear nowhere the server keeps or moves data: not in any Postgres table
// (messages, outbox, mail, audit), not in any Redis key, not in the pub/sub payload a CS
// receives. Checked raw, base64 and hex, since a careless server would store it in one of those.
func TestServerNeverSeesPlaintext(t *testing.T) {
	ctx := context.Background()
	s := startE2E(t)
	s.st.EnableE2EE(ctx, 1)
	bob := s.device(t, "bob", "pc")
	alice := s.device(t, "alice", "phone")
	if err := s.reg.Register(ctx, "bob", "pc", "cs-9"); err != nil {
		t.Fatal(err)
	}
	sub := s.rdb.PSubscribe(ctx, "cs:*")
	defer sub.Close()
	if _, err := sub.Receive(ctx); err != nil {
		t.Fatal(err)
	}

	const canary = "CANARY-7f3a-only-alice-and-bob-know-this"
	s.send(t, alice, 1, "c-1", canary)
	var published []string
	select {
	case m := <-sub.Channel():
		published = append(published, m.Payload)
	case <-time.After(3 * time.Second):
		t.Fatal("no DELIVER was published for bob's CS: the pub/sub check would prove nothing")
	}
	// Positive control: the same scan must FIND a plaintext canary sent in conv 2, which is not
	// E2EE. Without it, a scan that silently read nothing would pass this test too.
	const control = "CONTROL-plaintext-in-a-normal-conversation"
	var ctl proto.AckBatchMsg
	in := proto.SendBatchMsg{ConvID: 2, Items: []proto.SendItem{{ClientMsgID: "ctl", Body: control}}}
	if code := s.post(t, "/send_batch", "alice", "phone", in, &ctl); code != http.StatusOK || len(ctl.Items) != 1 || ctl.Items[0].Status != proto.AckOK {
		t.Fatalf("control send = %d %+v", code, ctl)
	}
	if got := open(t, bob, s.sync(t, "bob", 1)[0]); got != canary {
		t.Fatalf("bob read %q", got)
	}

	forms := []string{canary, base64.StdEncoding.EncodeToString([]byte(canary)), hex.EncodeToString([]byte(canary))}
	controlSeen := false
	leaks := func(where, text string) {
		for _, f := range forms {
			if strings.Contains(text, f) {
				t.Errorf("plaintext found in %s", where)
			}
		}
		controlSeen = controlSeen || strings.Contains(text, control)
	}
	for _, p := range published {
		leaks("the PUBLISH to the CS", p)
	}
	pg, err := pgxConn(ctx, t)
	if err != nil {
		t.Fatal(err)
	}
	defer pg.Close(ctx)
	for _, table := range []string{"messages", "outbox", "e2e_mail", "e2e_devices", "e2e_prekeys", "audit_log"} {
		var dump string
		if err := pg.QueryRow(ctx, `SELECT COALESCE(string_agg(t::text, E'\n'), '') FROM `+table+` t`).Scan(&dump); err != nil {
			t.Fatal(err)
		}
		leaks("Postgres table "+table, dump)
	}
	keysFound, _ := s.rdb.Keys(ctx, "*").Result()
	for _, k := range keysFound {
		dump, _ := s.rdb.Dump(ctx, k).Result()
		leaks("Redis key "+k, dump)
	}
	if !controlSeen {
		t.Fatal("the scan did not find the plaintext control message: it is not looking where data lives")
	}
}

// TestRemovedMemberCantReadNewMessages (ZL-M7 E3, handbook ch16 / Sender Keys trade-off): carol
// leaves conv 2. Her copy of alice's sender key still reads what she was sent before, but alice's
// next message uses a NEW sender key, distributed only to the remaining devices. Without the
// rotation, a removed member keeps reading the group forever with the key she already has.
func TestRemovedMemberCantReadNewMessages(t *testing.T) {
	ctx := context.Background()
	s := startE2E(t)
	s.st.EnableE2EE(ctx, 2) // conv 2 = alice, bob, carol
	bob := s.device(t, "bob", "pc")
	carol := s.device(t, "carol", "pc")
	alice := s.device(t, "alice", "phone")
	s.send(t, alice, 2, "g-1", "before")
	first := s.sync(t, "bob", 2)[0]
	open(t, carol, first)

	pg, err := pgxConn(ctx, t)
	if err != nil {
		t.Fatal(err)
	}
	defer pg.Close(ctx)
	if _, err := pg.Exec(ctx, `DELETE FROM conv_members WHERE conv_id = 2 AND user_id = 'carol'`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		pg.Exec(context.Background(), `INSERT INTO conv_members VALUES (2, 'carol') ON CONFLICT DO NOTHING`)
	})
	alice.mu.Lock()
	clear(alice.convs) // as if convTTL had passed
	alice.mu.Unlock()

	s.send(t, alice, 2, "g-2", "after carol left")
	second := s.sync(t, "bob", 2)[1]
	if got := open(t, bob, second); got != "after carol left" {
		t.Fatalf("bob read %q", got)
	}
	if _, err := carol.Open(ctx, asChat(second)); err == nil {
		t.Fatal("carol, removed from the conversation, decrypted a message sent after she left")
	}
}

// TestNewDeviceCannotReadHistory (ZL-M7 E6): bob links a tablet after alice's first message.
// The tablet gets alice's sender key at its CURRENT position, so the message before it stays
// unreadable (by design: a stolen new device can't pull history), the next one reads fine.
func TestNewDeviceCannotReadHistory(t *testing.T) {
	ctx := context.Background()
	s := startE2E(t)
	s.st.EnableE2EE(ctx, 1)
	s.device(t, "bob", "pc")
	alice := s.device(t, "alice", "phone")
	s.send(t, alice, 1, "h-1", "old")
	tablet := s.device(t, "bob", "tablet")
	alice.mu.Lock()
	clear(alice.convs)
	alice.mu.Unlock()
	s.send(t, alice, 1, "h-2", "new")
	msgs := s.sync(t, "bob", 1)
	if _, err := tablet.Open(ctx, asChat(msgs[0])); err == nil {
		t.Fatal("a device linked later decrypted history")
	}
	if got := open(t, tablet, msgs[1]); got != "new" {
		t.Fatalf("tablet read %q", got)
	}
}

// TestSafetyNumberExposesANewDevice (ZL-M7 E6, the ghost-device attack): alice and bob compute
// the same number. Then a device appears on bob's account (bob's tablet, or a server quietly
// adding one to read along). The number changes, and alice's client says so after she pinned it.
func TestSafetyNumberExposesANewDevice(t *testing.T) {
	ctx := context.Background()
	s := startE2E(t)
	bob := s.device(t, "bob", "pc")
	alice := s.device(t, "alice", "phone")
	na, changed, err := alice.SafetyNumber(ctx, "bob")
	if err != nil || changed {
		t.Fatal(err, changed)
	}
	nb, _, _ := bob.SafetyNumber(ctx, "alice")
	if na != nb || len(strings.ReplaceAll(na, " ", "")) != 60 {
		t.Fatalf("alice sees %q, bob sees %q: want the same 60 digits", na, nb)
	}
	alice.Pin(ctx, "bob")
	s.device(t, "bob", "ghost")
	if _, changed, _ := alice.SafetyNumber(ctx, "bob"); !changed {
		t.Fatal("a new device on bob's account did not change the pinned safety number")
	}
}

// pgxConn is a plain connection to the test database (no reset), for inspecting tables.
func pgxConn(ctx context.Context, t *testing.T) (*pgx.Conn, error) {
	return pgx.Connect(ctx, testenv.URL(t))
}

// uploadSealed encrypts and uploads path as user, returning the attachment and the file key.
func (s e2eStack) uploadSealed(t *testing.T, user, path string) (proto.Attachment, []byte) {
	t.Helper()
	key, err := e2ee.NewFileKey()
	if err != nil {
		t.Fatal(err)
	}
	src, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	out, err := os.CreateTemp(t.TempDir(), "sealed-*.bin")
	if err != nil {
		t.Fatal(err)
	}
	if err := e2ee.EncryptStream(out, src, key); err != nil {
		t.Fatal(err)
	}
	out.Close()
	att, err := clienthttp.Upload(context.Background(), s.url, user, "phone", out.Name())
	if err != nil {
		t.Fatal(err)
	}
	return att, key
}

// TestMediaBlobIsCiphertext (ZL-M7 E5): what lands on the server's disk is noise that only the
// key inside the sealed message turns back into the file, and the server's record of it reveals
// neither the real name nor the type.
func TestMediaBlobIsCiphertext(t *testing.T) {
	s := startE2E(t)
	plain := bytes.Repeat([]byte("evidence video frame "), 10000) // > 3 segments of 64 KiB
	path := filepath.Join(t.TempDir(), "bodycam.mp4")
	os.WriteFile(path, plain, 0o600)
	att, key := s.uploadSealed(t, "alice", path)
	if att.Mime != "application/octet-stream" || strings.Contains(att.Name, "bodycam") {
		t.Fatalf("server record %+v reveals the file", att)
	}
	blob, err := os.ReadFile(filepath.Join(s.mediaDir, att.MediaID, "data"))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(blob, []byte("evidence video frame")) {
		t.Fatal("the stored blob contains plaintext")
	}
	var out bytes.Buffer
	if err := e2ee.DecryptStream(&out, bytes.NewReader(blob), key); err != nil || !bytes.Equal(out.Bytes(), plain) {
		t.Fatalf("decrypting the blob with the sealed key: %v", err)
	}
}

// TestSameFileTwoUsersTwoBlobs: content addressing deduplicated a re-upload by the same owner;
// with E2EE every upload has its own random key, so the same file from alice and from bob is two
// different blobs. The server can't tell they are the same file, which is the point: convergent
// encryption (key = hash of the file) would bring dedupe back and let anyone holding a file
// prove you uploaded it.
func TestSameFileTwoUsersTwoBlobs(t *testing.T) {
	s := startE2E(t)
	path := filepath.Join(t.TempDir(), "meme.jpg")
	os.WriteFile(path, []byte("the same funny picture"), 0o600)
	a, _ := s.uploadSealed(t, "alice", path)
	b, _ := s.uploadSealed(t, "bob", path)
	if a.SHA256 == b.SHA256 {
		t.Fatal("two users' encryptions of one file hash the same: the server can link them")
	}
}

// deviceAt creates a device's Crypto with its files under dir (so a test can restart it).
func (s e2eStack) deviceAt(t *testing.T, dir, user, dev string) *Crypto {
	t.Helper()
	c, err := NewCrypto(context.Background(), s.url, user, dev, "", filepath.Join(dir, user+"-"+dev+".json"))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// forget drops c's cached conversation views, as if convTTL had passed.
func forget(c *Crypto) {
	c.mu.Lock()
	clear(c.convs)
	c.mu.Unlock()
}

// TestSimultaneousFirstContact (ZL-M7 review #1): alice and bob each send their first sealed
// message before reading the other's mail, so each starts a session AND accepts the other's.
// With one session per peer, each side overwrote its own and the pair stopped agreeing: the
// next key distribution (a second conversation) was unreadable forever. Keeping the sessions as a
// list lets the receiver try both.
func TestSimultaneousFirstContact(t *testing.T) {
	ctx := context.Background()
	s := startE2E(t)
	s.st.EnableE2EE(ctx, 1)
	s.st.EnableE2EE(ctx, 2)
	alice := s.device(t, "alice", "phone")
	bob := s.device(t, "bob", "pc")
	s.send(t, alice, 1, "a-1", "from alice")
	s.send(t, bob, 1, "b-1", "from bob")
	msgs := s.sync(t, "alice", 1)
	if got := open(t, bob, msgs[0]); got != "from alice" {
		t.Fatalf("bob read %q", got)
	}
	if got := open(t, alice, msgs[1]); got != "from bob" {
		t.Fatalf("alice read %q", got)
	}
	// The second conversation's key travels over the sessions the race left behind.
	s.send(t, alice, 2, "a-2", "conv two")
	if got := open(t, bob, s.sync(t, "bob", 2)[0]); got != "conv two" {
		t.Fatalf("bob read %q in conv 2", got)
	}
}

// TestReinstalledPeerGetsANewKey (ZL-M7 review #4, #5): bob deletes his app data and comes back
// with a new identity under the same device name. Alice must notice (the identity fingerprint
// changed), rotate her sender key, open a new session from a fresh prekey, and bob must read her
// next message. Before the fix she kept using the old session, which bob no longer had.
func TestReinstalledPeerGetsANewKey(t *testing.T) {
	ctx := context.Background()
	s := startE2E(t)
	s.st.EnableE2EE(ctx, 1)
	bobDir := t.TempDir()
	bob := s.deviceAt(t, bobDir, "bob", "pc")
	alice := s.device(t, "alice", "phone")
	s.send(t, alice, 1, "r-1", "before")
	open(t, bob, s.sync(t, "bob", 1)[0])

	bob.Close()
	os.RemoveAll(bobDir)
	bob2 := s.deviceAt(t, t.TempDir(), "bob", "pc")
	forget(alice)
	s.send(t, alice, 1, "r-2", "after the reinstall")
	if got := open(t, bob2, s.sync(t, "bob", 1)[1]); got != "after the reinstall" {
		t.Fatalf("reinstalled bob read %q", got)
	}
}

// TestReplayedFirstMailIsRefused (ZL-M7 review #6): the server re-queues alice's first mail to
// bob. Accepting it again would reset bob's session and reinstall her sender key at its OLD
// position, so an old message would decrypt a second time. Bob refuses the replayed X3DH message
// and keeps the key he has: the old message stays a replay.
func TestReplayedFirstMailIsRefused(t *testing.T) {
	ctx := context.Background()
	s := startE2E(t)
	s.st.EnableE2EE(ctx, 1)
	bob := s.device(t, "bob", "pc")
	alice := s.device(t, "alice", "phone")
	s.send(t, alice, 1, "p-1", "once")
	pg, err := pgxConn(ctx, t)
	if err != nil {
		t.Fatal(err)
	}
	defer pg.Close(ctx)
	var sealed []byte
	if err := pg.QueryRow(ctx, `SELECT sealed FROM e2e_mail WHERE to_user='bob' AND to_device='pc'`).Scan(&sealed); err != nil {
		t.Fatal(err)
	}
	first := s.sync(t, "bob", 1)[0]
	open(t, bob, first)
	if _, err := pg.Exec(ctx, `INSERT INTO e2e_mail (to_user, to_device, from_user, from_device, sealed)
		VALUES ('bob', 'pc', 'alice', 'phone', $1)`, sealed); err != nil {
		t.Fatal(err)
	}
	if err := bob.FetchMail(ctx); err == nil {
		t.Fatal("the replayed first mail was accepted")
	}
	if _, err := bob.Open(ctx, asChat(first)); err == nil {
		t.Fatal("after the replayed mail, an already-read message decrypted again")
	}
}

// TestForgedSenderIdentityIsRefused (ZL-M7 review #2): the server queues mail "from alice/phone"
// sealed with ITS OWN identity, carrying its own sender key. Bob checks the identity in the X3DH
// message against the directory's entry for alice/phone, sees a different key, and refuses, so
// the server can't speak as alice with a key the safety number doesn't cover.
func TestForgedSenderIdentityIsRefused(t *testing.T) {
	ctx := context.Background()
	s := startE2E(t)
	bob := s.device(t, "bob", "pc")
	s.device(t, "alice", "phone") // the real alice/phone is in the directory
	mallory := s.device(t, "mallory", "evil")
	var r proto.BundleResp
	if err := mallory.do(ctx, http.MethodPost, "/keys/bundle", proto.BundleReq{User: "bob", Device: "pc"}, &r); err != nil {
		t.Fatal(err)
	}
	sess, err := e2ee.StartSession(mallory.k.Identity, toBundle(r.Devices[0]))
	if err != nil {
		t.Fatal(err)
	}
	sk, _ := e2ee.NewSenderKey(7)
	payload, _ := json.Marshal(skdmPayload{Conv: 1, Dist: sk.Distribution()})
	m, _ := sess.Encrypt(payload, mailAD("alice", "phone", "bob", "pc"))
	sealed, _ := json.Marshal(m)
	pg, err := pgxConn(ctx, t)
	if err != nil {
		t.Fatal(err)
	}
	defer pg.Close(ctx)
	if _, err := pg.Exec(ctx, `INSERT INTO e2e_mail (to_user, to_device, from_user, from_device, sealed)
		VALUES ('bob', 'pc', 'alice', 'phone', $1)`, sealed); err != nil {
		t.Fatal(err)
	}
	if err := bob.FetchMail(ctx); err == nil {
		t.Fatal("mail under alice's name with another identity was accepted")
	}
	if bob.k.Peers[peerKey(1, "alice", "phone", 7)] != nil {
		t.Fatal("the forged sender key was installed")
	}
}

// TestOneProcessPerDevice (ZL-M7 review #15): two processes as the same device would encrypt two
// different messages at the same chain position, reusing one AES-GCM key and nonce. The key
// file is locked; the second process is refused.
func TestOneProcessPerDevice(t *testing.T) {
	s := startE2E(t)
	dir := t.TempDir()
	first := s.deviceAt(t, dir, "alice", "phone")
	defer first.Close()
	if _, err := NewCrypto(context.Background(), s.url, "alice", "phone", "", filepath.Join(dir, "alice-phone.json")); err == nil {
		t.Fatal("a second process got the same device's keys")
	}
}

// TestDeadKeyDirectoryRefusesToSealButRemembersTheMode is the Crypto half of the e2e drill 5 fix: when
// the key directory stops answering, a conversation this device already saw encrypted must keep
// reporting WasE2EE (the client then retries and never downgrades), a conversation it never saw
// must report an error from IsE2EE (the client then sends plain), and Seal must fail.
func TestDeadKeyDirectoryRefusesToSealButRemembersTheMode(t *testing.T) {
	ctx := context.Background()
	s := startE2E(t)
	s.st.EnableE2EE(ctx, 1)
	s.device(t, "bob", "pc")
	alice := s.device(t, "alice", "phone")
	if on, _ := alice.IsE2EE(ctx, 1); !on { // learn conv 1's mode while the directory is up
		t.Fatal("conv 1 should be E2EE")
	}
	alice.base = "http://127.0.0.1:1" // the key directory stops answering
	forget(alice)
	if !alice.WasE2EE(1) {
		t.Fatal("conv 1 was seen encrypted; that must be remembered without the directory")
	}
	if alice.WasE2EE(2) {
		t.Fatal("conv 2 was never seen encrypted")
	}
	if _, err := alice.IsE2EE(ctx, 2); err == nil {
		t.Fatal("IsE2EE answered for an unseen conversation with the directory down")
	}
	if _, err := alice.Seal(ctx, 1, []byte("secret")); err == nil {
		t.Fatal("Seal succeeded with the key directory down")
	}
}

// TestContains: a pinned-device check built on contains must say "not there" for a missing or
// empty value, and must match exactly (not by prefix).
func TestContains(t *testing.T) {
	l := []string{"aa", "bb"}
	if !contains(l, "bb") || contains(l, "b") || contains(l, "") || contains(nil, "aa") {
		t.Fatal("contains is not an exact membership test")
	}
}

// TestLegacyClientFileContracts: a dropped or renamed key-file field must fail before it reaches a
// user's disk. (The state-file half of this contract is in filesystem.)
func TestLegacyClientFileContracts(t *testing.T) {
	t.Run("client-keys.json", func(t *testing.T) {
		fixture, err := os.ReadFile(filepath.Join("../../../../docs/qa/fixtures/clean-architecture", "client-keys.json"))
		if err != nil {
			t.Fatal(err)
		}
		var keys keyFile
		if err := json.Unmarshal(fixture, &keys); err != nil {
			t.Fatal(err)
		}
		encoded, err := json.Marshal(keys)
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

// TestEnableAndModeRoundTrip: Enable must flip the conversation to E2EE for this device
// immediately (not after the 2s mode cache expires) and Mode must report the seq it began at,
// which flagPlaintext uses to call out unsealed messages.
func TestEnableAndModeRoundTrip(t *testing.T) {
	ctx := context.Background()
	s := startE2E(t)
	alice := s.device(t, "alice", "phone")
	if _, on, err := alice.Mode(ctx, 2); err != nil || on {
		t.Fatalf("fresh conv: on=%v err=%v", on, err)
	}
	since, err := alice.Enable(ctx, 2)
	if err != nil {
		t.Fatal(err)
	}
	gotSince, on, err := alice.Mode(ctx, 2)
	if err != nil || !on || gotSince != since {
		t.Fatalf("after Enable: since=%d on=%v err=%v, want since %d on", gotSince, on, err, since)
	}
}
