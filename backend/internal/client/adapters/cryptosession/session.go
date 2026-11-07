// Package cryptosession is one device's end-to-end encryption session: key file, pairwise
// sessions, sender keys and the HTTP client for /keys/*.
package cryptosession

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/huydang/backend/internal/client/adapters/e2ee"
	"github.com/huydang/backend/internal/client/adapters/filesystem"
	"github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/chat"
)

// Crypto is one device's end-to-end encryption (ZL-M7 A10, learning/chat/E2EE.md): its keys, its
// pairwise sessions, the sender keys of every conversation, and the HTTP client for /keys/*.
//
// The scheme, in one paragraph: every device has an identity and publishes prekeys. Content is
// encrypted once per message with the sender's Sender Key for that conversation, so the Log still
// stores each message once. A sender key reaches each member device as a distribution message
// (SKDM) sealed in a pairwise Double Ratchet session set up with X3DH, through the /keys/mail
// mailbox, before the first message that needs it. The server routes all of it and can read none
// of it.
//
// Every key change is saved (fsync) BEFORE the key is used: a crash then loses at most an unused
// key, never reuses one. That is the "encrypt exactly once" rule of E2EE.md §3. The key file is
// also flock'ed: two processes running as the same device would load the same chain position and
// encrypt two different messages with one message key (one AES-GCM key+nonce, twice).
type Crypto struct {
	user, device, token, base, path string
	http                            *http.Client
	lock                            *os.File // holds the flock for the life of the process

	sealMu sync.Mutex // one Seal at a time: two concurrent distributions of one key would race
	mu     sync.Mutex
	k      keyFile
	convs  map[int64]convInfo // GET /keys/conv answers, cached for convTTL
}

var _ application.Crypto = (*Crypto)(nil)

// convTTL bounds how stale a cached conversation mode and device list may be.
const convTTL = 5 * time.Second

// lowPreKeys is when the client refills its one-time prekeys.
const lowPreKeys = 20

// maxSessionsPerPeer is how many pairwise sessions are kept per peer device. More than one,
// because two devices that contact each other at the same moment each start a session and each
// accept the other's (Signal keeps a list for the same reason); messages are tried against each.
const maxSessionsPerPeer = 3

// maxSeenInits bounds the replay memory of X3DH initial messages.
const maxSeenInits = 1000

// convInfo is a cached GET /keys/conv answer.
type convInfo struct {
	resp proto.ConvKeysResp
	at   time.Time
}

// keyFile is everything secret this device holds, saved as <user>-<device>.keys.json (0600).
type keyFile struct {
	Identity *e2ee.Identity                 `json:"identity"`
	SPK      *e2ee.SignedPreKey             `json:"spk"`
	OPKs     map[uint32]*e2ee.OneTimePreKey `json:"opks"` // private halves of published, unused prekeys
	NextOPK  uint32                         `json:"next_opk"`
	Sessions map[string][]*peerSession      `json:"sessions"` // "user/device" → sessions, preferred first
	Own      map[int64]*ownKey              `json:"own"`      // conversation → my sender key
	Peers    map[string]*e2ee.SenderKey     `json:"peers"`    // "conv/user/device/keyid" → a sender key I can read
	Pinned   map[string][]string            `json:"pinned"`   // user → device fingerprints I verified (`verify <user> ok`)
	Seen     []string                       `json:"seen"`     // hashes of X3DH ephemerals already accepted (replay guard)
	E2EE     map[int64]int64                `json:"e2ee"`     // conversations seen encrypted → since; one-way, so remembered
}

// peerSession is one pairwise session and the identity it was made with.
type peerSession struct {
	FP string        `json:"fp"` // fingerprint of the peer device's identity
	S  *e2ee.Session `json:"s"`
}

// ownKey is this device's sender key for one conversation and who has received it.
type ownKey struct {
	Key    *e2ee.SenderKey `json:"key"`
	SentTo map[string]bool `json:"sent_to"` // "user/device#fingerprint" that hold this key
}

// skdmPayload is what travels inside a pairwise message: a sender key for one conversation.
type skdmPayload struct {
	Conv int64                    `json:"conv"`
	Dist e2ee.DistributionMessage `json:"dist"`
}

// fingerprint names one device identity: a reinstalled device has the same user/device name and
// a different fingerprint, which is how senders notice and stop using the old session and key.
func fingerprint(id proto.IdentityKey) string {
	h := sha256.Sum256(append(append([]byte{}, id.Sign...), id.DH...))
	return hex.EncodeToString(h[:8])
}

// NewCrypto loads (or creates and publishes) this device's keys. base is the core URL from
// HELLO_OK.media; statePath is the client state file, next to which the key file lives.
func NewCrypto(ctx context.Context, base, user, device, token, statePath string) (*Crypto, error) {
	c := &Crypto{user: user, device: device, token: token, base: base, http: &http.Client{Timeout: 5 * time.Second},
		path: filepath.Join(filepath.Dir(statePath), user+"-"+device+".keys.json"), convs: map[int64]convInfo{}}
	if err := os.MkdirAll(filepath.Dir(c.path), 0o700); err != nil {
		return nil, err
	}
	lock, err := os.OpenFile(c.path+".lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, fmt.Errorf("another process is already running as %s/%s (its keys are locked): %w", user, device, err)
	}
	c.lock = lock
	b, err := os.ReadFile(c.path)
	switch {
	case err == nil:
		if err := json.Unmarshal(b, &c.k); err != nil {
			c.Close()
			return nil, fmt.Errorf("key file %s: %w", c.path, err)
		}
	case errors.Is(err, os.ErrNotExist):
		if err := c.generate(); err != nil {
			c.Close()
			return nil, err
		}
	default:
		c.Close()
		return nil, err
	}
	c.k.init()
	if err := c.publish(ctx); err != nil {
		c.Close()
		return nil, err
	}
	return c, nil
}

// Close releases the key file lock (tests; a real client holds it until exit).
func (c *Crypto) Close() {
	if c.lock != nil {
		c.lock.Close()
	}
}

// init makes every map usable after a load from an older or empty file.
func (k *keyFile) init() {
	if k.OPKs == nil {
		k.OPKs = map[uint32]*e2ee.OneTimePreKey{}
	}
	if k.Sessions == nil {
		k.Sessions = map[string][]*peerSession{}
	}
	if k.Own == nil {
		k.Own = map[int64]*ownKey{}
	}
	if k.Peers == nil {
		k.Peers = map[string]*e2ee.SenderKey{}
	}
	if k.Pinned == nil {
		k.Pinned = map[string][]string{}
	}
	if k.E2EE == nil {
		k.E2EE = map[int64]int64{}
	}
}

// generate creates a new identity and signed prekey for a device that has none.
func (c *Crypto) generate() error {
	id, err := e2ee.NewIdentity()
	if err != nil {
		return err
	}
	spk, err := e2ee.NewSignedPreKey(id, 1)
	if err != nil {
		return err
	}
	c.k = keyFile{Identity: id, SPK: spk, NextOPK: 1}
	c.k.init()
	return nil
}

// publish registers this device and tops up its one-time prekeys to 100 when fewer than
// lowPreKeys are left on the server. New private halves are saved BEFORE the public halves are
// published: a prekey someone fetched must always be one this device can still open.
func (c *Crypto) publish(ctx context.Context) error {
	var count struct {
		Count int `json:"count"`
	}
	if err := c.do(ctx, http.MethodGet, "/keys/count", nil, &count); err != nil {
		return err
	}
	c.mu.Lock()
	var fresh []e2ee.OneTimePreKey
	if count.Count < lowPreKeys {
		var err error
		if fresh, err = e2ee.NewOneTimePreKeys(c.k.NextOPK, 100-count.Count); err != nil {
			c.mu.Unlock()
			return err
		}
		for i := range fresh {
			c.k.OPKs[fresh[i].ID] = &fresh[i]
		}
		c.k.NextOPK += uint32(len(fresh))
	}
	pub := c.k.Identity.Public()
	req := proto.PublishKeysReq{Identity: proto.IdentityKey{Sign: pub.Sign, DH: pub.DH},
		SPKID: c.k.SPK.ID, SPK: c.k.SPK.Pub, SPKSig: c.k.SPK.Sig}
	for _, p := range fresh {
		req.OPKs = append(req.OPKs, proto.PreKeyPub{ID: p.ID, Pub: p.Pub})
	}
	err := c.saveLocked()
	c.mu.Unlock()
	if err != nil {
		return err
	}
	return c.do(ctx, http.MethodPost, "/keys/publish", req, nil)
}

// saveLocked writes the key file durably (fsync, rename, fsync dir) with mode 0600. c.mu held.
func (c *Crypto) saveLocked() error {
	b, err := json.Marshal(&c.k)
	if err != nil {
		return err
	}
	return filesystem.WriteFileDurably(c.path, b, 0o600)
}

// do calls /keys/* as this device and decodes a JSON answer into out (may be nil).
func (c *Crypto) do(ctx context.Context, method, path string, in, out any) error {
	var body []byte
	if in != nil {
		body, _ = json.Marshal(in)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set(proto.HeaderUser, c.user)
	req.Header.Set(proto.HeaderDevice, c.device)
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("%s %s: HTTP %d", method, path, resp.StatusCode)
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}

// conv returns the conversation's mode and member devices, cached for convTTL.
func (c *Crypto) conv(ctx context.Context, conv int64) (proto.ConvKeysResp, error) {
	c.mu.Lock()
	ci, ok := c.convs[conv]
	c.mu.Unlock()
	if ok && time.Since(ci.at) < convTTL {
		return ci.resp, nil
	}
	var r proto.ConvKeysResp
	if err := c.do(ctx, http.MethodGet, "/keys/conv/"+strconv.FormatInt(conv, 10), nil, &r); err != nil {
		return r, err
	}
	c.mu.Lock()
	c.convs[conv] = convInfo{resp: r, at: time.Now()}
	if _, known := c.k.E2EE[conv]; r.E2EE && !known {
		c.k.E2EE[conv] = r.Since
		c.saveLocked()
	}
	c.mu.Unlock()
	return r, nil
}

// WasE2EE reports whether this device has ever seen conv encrypted. Encryption can't be switched
// off, so this survives a key directory that stops answering: such a conversation is never sent
// plaintext by mistake.
func (c *Crypto) WasE2EE(conv int64) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	_, ok := c.k.E2EE[conv]
	return ok
}

// IsE2EE reports whether conv is end-to-end encrypted, so `send` knows to seal.
func (c *Crypto) IsE2EE(ctx context.Context, conv int64) (bool, error) {
	r, err := c.conv(ctx, conv)
	return r.E2EE, err
}

// Mode reports whether conv is E2EE and since which seq, for flagging plaintext that arrives in
// an encrypted conversation (a server can inject unsealed messages; the client must say so).
func (c *Crypto) Mode(ctx context.Context, conv int64) (since int64, on bool, err error) {
	r, err := c.conv(ctx, conv)
	return r.Since, r.E2EE, err
}

// Enable switches conv to E2EE (POST /keys/conv/{id}/enable) and returns the seq from which on
// every message is sealed.
func (c *Crypto) Enable(ctx context.Context, conv int64) (int64, error) {
	var r struct {
		Since int64 `json:"since"`
	}
	err := c.do(ctx, http.MethodPost, "/keys/conv/"+strconv.FormatInt(conv, 10)+"/enable", nil, &r)
	c.mu.Lock()
	delete(c.convs, conv)
	c.mu.Unlock()
	return r.Since, err
}

// contentAD is the associated data of a conversation message: it binds the ciphertext to its
// conversation and sender, so the server can't replay it into another conversation or present
// it as someone else's. Not dev_seq/inc (the client renumbers queued messages) and not seq/ts
// (assigned after encryption); the sender key's own iteration rejects a replay in place.
func contentAD(conv int64, user, device string) []byte {
	return adOf("chat-e2ee/1", strconv.FormatInt(conv, 10), user, device)
}

// mailAD is the associated data of a pairwise mail item: from which device to which.
func mailAD(fromUser, fromDevice, toUser, toDevice string) []byte {
	return adOf("chat-mail/1", fromUser, fromDevice, toUser, toDevice)
}

// adOf length-prefixes each part so ("ab","c") and ("a","bc") never collide.
func adOf(parts ...string) []byte {
	var b bytes.Buffer
	for _, p := range parts {
		binary.Write(&b, binary.BigEndian, uint32(len(p)))
		b.WriteString(p)
	}
	return b.Bytes()
}

// peerKey names a readable sender key.
func peerKey(conv int64, user, device string, keyID uint32) string {
	return fmt.Sprintf("%d/%s/%s/%d", conv, user, device, keyID)
}

// Seal encrypts plaintext for conv and returns the Sealed bytes of a SEND. Before encrypting it
// makes sure every member device holds this device's current sender key:
//
//   - a device that LEFT, or whose identity CHANGED (a reinstall: same name, new fingerprint),
//     forces a new sender key, so nobody outside the current device set reads what comes next
//     (the O(members × devices) cost of Sender Keys);
//   - every listed device that lacks the key gets an SKDM, sealed in a pairwise session (opened
//     with X3DH from its bundle if needed), posted to /keys/mail BEFORE this message is sent.
//
// The chain advance is saved before the ciphertext is returned, so the caller can put it in the
// outbox and resend the same bytes forever: a retry never encrypts twice. Seals run one at a time
// (sealMu): two concurrent ones could hand a device two positions of one key.
func (c *Crypto) Seal(ctx context.Context, conv int64, plaintext []byte) ([]byte, error) {
	c.sealMu.Lock()
	defer c.sealMu.Unlock()
	info, err := c.conv(ctx, conv)
	if err != nil {
		return nil, err
	}
	self := c.user + "/" + c.device
	listed := map[string]proto.KeyBundle{} // "user/device#fp" → device
	for _, d := range info.Devices {
		if d.User+"/"+d.Device != self {
			listed[d.User+"/"+d.Device+"#"+fingerprint(d.Identity)] = d
		}
	}

	c.mu.Lock()
	own := c.k.Own[conv]
	for holder := range ownHolders(own) {
		if _, still := listed[holder]; !still {
			own = nil // a device left or was replaced: rotate
			break
		}
	}
	if own == nil {
		var id [4]byte
		rand.Read(id[:])
		sk, err := e2ee.NewSenderKey(binary.BigEndian.Uint32(id[:]))
		if err != nil {
			c.mu.Unlock()
			return nil, err
		}
		own = &ownKey{Key: sk, SentTo: map[string]bool{}}
		c.k.Own[conv] = own
		mine, _ := e2ee.NewSenderKeyFromDistribution(sk.Distribution()) // so this device reads its own messages on SYNC
		c.k.Peers[peerKey(conv, c.user, c.device, sk.KeyID)] = mine
	}
	var missing []proto.KeyBundle
	for k, d := range listed {
		if !own.SentTo[k] {
			missing = append(missing, d)
		}
	}
	c.mu.Unlock()

	if len(missing) > 0 {
		if err := c.distribute(ctx, conv, own, missing); err != nil {
			return nil, err
		}
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	msg, err := own.Key.Encrypt(plaintext, contentAD(conv, c.user, c.device))
	if err != nil {
		return nil, err
	}
	if err := c.saveLocked(); err != nil {
		return nil, err
	}
	return json.Marshal(msg)
}

// ownHolders lists the devices that hold own's key (none for a nil key).
func ownHolders(own *ownKey) map[string]bool {
	if own == nil {
		return nil
	}
	return own.SentTo
}

// sessionFor returns the preferred session with the device whose identity has fingerprint fp,
// or nil. c.mu held.
func (c *Crypto) sessionFor(ud, fp string) *e2ee.Session {
	for _, ps := range c.k.Sessions[ud] {
		if ps.FP == fp {
			return ps.S
		}
	}
	return nil
}

// addSession makes s the preferred session with ud, keeping a few older ones. c.mu held.
func (c *Crypto) addSession(ud, fp string, s *e2ee.Session) {
	list := append([]*peerSession{{FP: fp, S: s}}, c.k.Sessions[ud]...)
	if len(list) > maxSessionsPerPeer {
		list = list[:maxSessionsPerPeer]
	}
	c.k.Sessions[ud] = list
}

// distribute sends own's current position to each device in to, through pairwise sessions.
func (c *Crypto) distribute(ctx context.Context, conv int64, own *ownKey, to []proto.KeyBundle) error {
	bundles := map[string]proto.KeyBundle{} // fetched only for devices without a session to that identity
	c.mu.Lock()
	var need []proto.KeyBundle
	for _, d := range to {
		if c.sessionFor(d.User+"/"+d.Device, fingerprint(d.Identity)) == nil {
			need = append(need, d)
		}
	}
	c.mu.Unlock()
	for _, d := range need {
		// One device at a time: asking per user would pop a one-time prekey from EVERY device of
		// that user, including ones we already have sessions with (review #12).
		var r proto.BundleResp
		if err := c.do(ctx, http.MethodPost, "/keys/bundle", proto.BundleReq{User: d.User, Device: d.Device}, &r); err != nil {
			return err
		}
		for _, b := range r.Devices {
			if b.Device == d.Device && fingerprint(b.Identity) == fingerprint(d.Identity) {
				bundles[b.User+"/"+b.Device] = b
			}
		}
	}

	c.mu.Lock()
	payload, _ := json.Marshal(skdmPayload{Conv: conv, Dist: own.Key.Distribution()})
	var items []proto.MailItem
	var sent []string
	for _, d := range to {
		ud, fp := d.User+"/"+d.Device, fingerprint(d.Identity)
		s := c.sessionFor(ud, fp)
		if s == nil {
			b, ok := bundles[ud]
			if !ok {
				continue // no bundle for that identity: it gets the key on a later message
			}
			var err error
			if s, err = e2ee.StartSession(c.k.Identity, toBundle(b)); err != nil {
				c.mu.Unlock()
				return fmt.Errorf("session with %s: %w", ud, err)
			}
			c.addSession(ud, fp, s)
		}
		m, err := s.Encrypt(payload, mailAD(c.user, c.device, d.User, d.Device))
		if err != nil {
			c.mu.Unlock()
			return err
		}
		sealed, _ := json.Marshal(m)
		items = append(items, proto.MailItem{ToUser: d.User, ToDevice: d.Device, Sealed: sealed})
		sent = append(sent, ud+"#"+fp)
	}
	err := c.saveLocked() // ratchets advanced: save before the mail can be read
	c.mu.Unlock()
	if err != nil || len(items) == 0 {
		return err
	}
	if err := c.do(ctx, http.MethodPost, "/keys/mail", proto.MailReq{Items: items}, nil); err != nil {
		return err
	}
	c.mu.Lock()
	for _, k := range sent {
		own.SentTo[k] = true
	}
	err = c.saveLocked()
	c.mu.Unlock()
	return err
}

// toBundle converts a directory answer to the e2ee shape.
func toBundle(b proto.KeyBundle) e2ee.Bundle {
	out := e2ee.Bundle{Identity: e2ee.IdentityKey{Sign: b.Identity.Sign, DH: b.Identity.DH},
		SPKID: b.SPKID, SPK: b.SPK, SPKSig: b.SPKSig}
	if b.OPK != nil {
		out.OPK = &e2ee.PreKeyPublic{ID: b.OPK.ID, Pub: b.OPK.Pub}
	}
	return out
}

// Open decrypts a sealed message. An unknown sender key means its SKDM is still in the mailbox:
// fetch the mail and try again once.
func (c *Crypto) Open(ctx context.Context, m chat.Message) ([]byte, error) {
	var sm e2ee.SenderKeyMessage
	if err := json.Unmarshal(m.Sealed, &sm); err != nil {
		return nil, fmt.Errorf("not a sender key message: %w", err)
	}
	pk := peerKey(m.ConvID, m.Sender, m.SenderDevice, sm.KeyID)
	c.mu.Lock()
	key := c.k.Peers[pk]
	c.mu.Unlock()
	if key == nil {
		if err := c.FetchMail(ctx); err != nil && !errors.Is(err, errSomeMail) {
			return nil, err
		}
		c.mu.Lock()
		key = c.k.Peers[pk]
		c.mu.Unlock()
		if key == nil {
			return nil, errors.New("no key from that device (sent before this device joined, or its key hasn't arrived)")
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	pt, err := key.Decrypt(&sm, contentAD(m.ConvID, m.Sender, m.SenderDevice))
	if err != nil {
		return nil, err
	}
	return pt, c.saveLocked()
}

// errSomeMail means some mail items could not be opened (the others were).
var errSomeMail = errors.New("some key messages could not be opened")

// FetchMail opens every queued mail item and installs the sender keys inside, then acknowledges
// them by id. An item that can't be opened is acknowledged too: leaving it would make every later
// fetch fail on it forever, the poison-message rule. Before opening a NEW session from an X3DH
// initial message it checks that identity against the directory (review #2), so a server can't
// slip in its own key under a known sender's name without the safety number changing.
func (c *Crypto) FetchMail(ctx context.Context) error {
	var r proto.MailReq
	if err := c.do(ctx, http.MethodGet, "/keys/mail", nil, &r); err != nil {
		return err
	}
	if len(r.Items) == 0 {
		return nil
	}
	directory := map[string]string{} // "user/device" → identity fingerprint the directory publishes
	fetched := map[string]bool{}
	for _, it := range r.Items {
		if fetched[it.FromUser] {
			continue
		}
		fetched[it.FromUser] = true
		var d proto.BundleResp
		if err := c.do(ctx, http.MethodGet, "/keys/devices/"+it.FromUser, nil, &d); err != nil {
			return err
		}
		for _, b := range d.Devices {
			directory[b.User+"/"+b.Device] = fingerprint(b.Identity)
		}
	}

	c.mu.Lock()
	var bad int
	usedOPK := false
	ids := make([]int64, 0, len(r.Items))
	for _, it := range r.Items {
		ids = append(ids, it.ID)
		used, err := c.openMailLocked(it, directory)
		usedOPK = usedOPK || used
		if err != nil {
			bad++
		}
	}
	err := c.saveLocked()
	c.mu.Unlock()
	if err != nil {
		return err
	}
	if err := c.do(ctx, http.MethodPost, "/keys/mail/ack", proto.MailAck{IDs: ids}, nil); err != nil {
		return err
	}
	if usedOPK { // someone consumed a one-time prekey: top the directory back up if it ran low
		if err := c.publish(ctx); err != nil {
			return err
		}
	}
	if bad > 0 {
		return fmt.Errorf("%w (%d)", errSomeMail, bad)
	}
	return nil
}

// openMailLocked decrypts one item with one of the sender's pairwise sessions, or accepts a new
// session from its X3DH initial message, and installs the sender key inside. It reports whether
// a one-time prekey was used. c.mu held.
func (c *Crypto) openMailLocked(it proto.MailItem, directory map[string]string) (usedOPK bool, err error) {
	var m e2ee.Message
	if err := json.Unmarshal(it.Sealed, &m); err != nil {
		return false, err
	}
	from := it.FromUser + "/" + it.FromDevice
	ad := mailAD(it.FromUser, it.FromDevice, c.user, c.device)
	var pt []byte
	err = errors.New("no session")
	for i, ps := range c.k.Sessions[from] {
		if pt, err = ps.S.Decrypt(&m, ad); err == nil {
			if i > 0 { // the peer is using this one: prefer it from now on
				c.k.Sessions[from] = append([]*peerSession{ps}, append(c.k.Sessions[from][:i:i], c.k.Sessions[from][i+1:]...)...)
			}
			break
		}
	}
	if err != nil && m.Init != nil {
		usedOPK, pt, err = c.acceptLocked(it, m, from, ad, directory)
	}
	if err != nil {
		return usedOPK, err
	}
	var p skdmPayload
	if err := json.Unmarshal(pt, &p); err != nil {
		return usedOPK, err
	}
	pk := peerKey(p.Conv, it.FromUser, it.FromDevice, p.Dist.KeyID)
	if c.k.Peers[pk] != nil {
		// Keep the key we have (review #6): a second SKDM for the same key id is a duplicate or a
		// replay at an older position, and installing it would rewind the chain and make
		// already-read messages decryptable again.
		return usedOPK, nil
	}
	sk, err := e2ee.NewSenderKeyFromDistribution(p.Dist)
	if err != nil {
		return usedOPK, err
	}
	c.k.Peers[pk] = sk
	return usedOPK, nil
}

// acceptLocked opens a new pairwise session from an X3DH initial message, after three checks:
// the ephemeral key was never accepted before (a replayed first message would reset the
// session); the identity in it is the one the directory publishes for that device (else the
// server is posing as the sender); and, if the user pinned this contact with `verify <user> ok`,
// that identity is one they verified. c.mu held.
func (c *Crypto) acceptLocked(it proto.MailItem, m e2ee.Message, from string, ad []byte, directory map[string]string) (bool, []byte, error) {
	init := *m.Init
	eh := sha256.Sum256(init.Ephemeral)
	seen := hex.EncodeToString(eh[:])
	for _, s := range c.k.Seen {
		if s == seen {
			return false, nil, errors.New("replayed X3DH initial message")
		}
	}
	fp := fingerprint(proto.IdentityKey{Sign: init.Identity.Sign, DH: init.Identity.DH})
	if want := directory[from]; want == "" || want != fp {
		return false, nil, fmt.Errorf("%s's identity in the message is not the one the directory publishes", from)
	}
	if pinned := c.k.Pinned[it.FromUser]; len(pinned) > 0 && !contains(pinned, fp) {
		return false, nil, fmt.Errorf("%s has a device you have not verified (safety number changed): run `verify %s`", it.FromUser, it.FromUser)
	}
	var opk *e2ee.OneTimePreKey
	if init.OPKID != nil {
		opk = c.k.OPKs[*init.OPKID]
	}
	s, err := e2ee.AcceptSession(c.k.Identity, c.k.SPK, opk, init)
	if err != nil {
		return false, nil, err
	}
	pt, err := s.Decrypt(&m, ad)
	if err != nil {
		return false, nil, err
	}
	c.addSession(from, fp, s) // older sessions stay: a simultaneous first contact needs both
	c.k.Seen = append(c.k.Seen, seen)
	if len(c.k.Seen) > maxSeenInits {
		c.k.Seen = c.k.Seen[len(c.k.Seen)-maxSeenInits:]
	}
	if opk != nil {
		delete(c.k.OPKs, opk.ID) // one-time: its private half must never be usable again
	}
	return opk != nil, pt, nil
}

// contains reports whether list has s.
func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// deviceKeys fetches a user's device identities from the directory, sorted.
func (c *Crypto) deviceKeys(ctx context.Context, user string) (keys [][]byte, fps []string, err error) {
	var r proto.BundleResp
	if err := c.do(ctx, http.MethodGet, "/keys/devices/"+user, nil, &r); err != nil {
		return nil, nil, err
	}
	for _, d := range r.Devices {
		keys = append(keys, append(append([]byte{}, d.Identity.Sign...), d.Identity.DH...))
		fps = append(fps, fingerprint(d.Identity))
	}
	sort.Slice(keys, func(i, j int) bool { return bytes.Compare(keys[i], keys[j]) < 0 })
	sort.Strings(fps)
	return keys, fps, nil
}

// SafetyNumber computes the number this user and peer compare out of band, over every device
// identity both have published, and whether peer's devices differ from the ones pinned by
// `verify <user> ok`. A change means a device was added, removed or reinstalled: possibly the
// server adding a ghost device to read along.
func (c *Crypto) SafetyNumber(ctx context.Context, peer string) (number string, changed bool, err error) {
	mine, _, err := c.deviceKeys(ctx, c.user)
	if err != nil {
		return "", false, err
	}
	theirs, fps, err := c.deviceKeys(ctx, peer)
	if err != nil {
		return "", false, err
	}
	c.mu.Lock()
	pinned := c.k.Pinned[peer]
	c.mu.Unlock()
	changed = len(pinned) > 0 && fmt.Sprint(pinned) != fmt.Sprint(fps)
	return e2ee.SafetyNumber(c.user, mine, peer, theirs), changed, nil
}

// Pin records peer's current devices as verified. From then on a new session from a device of
// peer that is not among them is refused until the user verifies again.
func (c *Crypto) Pin(ctx context.Context, peer string) error {
	_, fps, err := c.deviceKeys(ctx, peer)
	if err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.k.Pinned[peer] = fps
	return c.saveLocked()
}
