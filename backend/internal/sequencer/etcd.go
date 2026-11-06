package sequencer

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// EtcdEpochBase is added to every etcd revision to make an epoch (ZL-M8 A16). Revisions start at
// 1 in a fresh etcd, while Postgres' partition_epoch may already hold Redis-era epochs (small
// numbers): without the base, the first etcd owner would be fenced by its predecessor's epoch.
// 2^40 is far above anything a Redis counter reaches and far below int64's limit.
const EtcdEpochBase = int64(1) << 40

// etcdBackend keeps partition leases in etcd (handbook ch10 "consensus, leader election,
// leases + fencing"). Compared with redisBackend:
//
//   - the fencing epoch is the key's create revision: etcd's revision is a single, cluster-wide
//     counter agreed by Raft, so it is linearizable and only ever grows. There is no separate
//     counter to lose in a flush or a failover, so fenced has nothing to repair;
//   - liveness is an etcd lease (TTL LeaseTTL) that every key this core holds is attached to. One
//     keep-alive per tick renews them all; a frozen core stops sending them, the lease expires
//     server-side and every key it held disappears at once;
//   - every write needs a Raft majority: with 3 members one may die, with 2 down acquire and renew
//     fail (and cores lose their partitions) rather than risk two owners. CP, deliberately.
//
// It talks to etcd's v3 JSON gateway (POST /v3/...), so the repo needs no etcd client library;
// int64 fields arrive as JSON strings and keys/values as base64, the gateway's encoding.
type etcdBackend struct {
	url    string
	prefix string // key namespace, e.g. "/chat/seq/"; tests use their own
	http   *http.Client

	mu       sync.Mutex
	lease    string    // this core's etcd lease id ("" until granted, or after it expired)
	lastKeep time.Time // when the lease was last kept alive
}

// NewEtcdLeases is NewLeases with leases in etcd at url (e.g. http://127.0.0.1:52379). The
// live-core directory (fair share) stays in Redis: it is a liveness hint, not a safety property.
func NewEtcdLeases(rdb *redis.Client, url, node, addr string, onLost func(p int)) *Leases {
	return newLeases(rdb, newEtcdBackend(url, "/chat/seq/"), node, addr, onLost)
}

// newEtcdBackend builds the backend; prefix namespaces its keys.
func newEtcdBackend(url, prefix string) *etcdBackend {
	return &etcdBackend{url: strings.TrimRight(url, "/"), prefix: prefix, http: &http.Client{Timeout: 2 * time.Second}}
}

// key is the lease key of partition p.
func (b *etcdBackend) key(p int) string { return b.prefix + "owner/" + strconv.Itoa(p) }

// b64 encodes a key or value the way the gateway expects.
func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

// call POSTs one gateway request and decodes the answer.
func (b *etcdBackend) call(ctx context.Context, path string, in, out any) error {
	body, _ := json.Marshal(in)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.url+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	resp, err := b.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		var e struct {
			Message string `json:"message"`
		}
		json.NewDecoder(resp.Body).Decode(&e)
		return fmt.Errorf("etcd %s: HTTP %d %s", path, resp.StatusCode, e.Message)
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

// etcdKV is one key as the gateway returns it.
type etcdKV struct {
	Key            string `json:"key"`
	Value          string `json:"value"`
	CreateRevision string `json:"create_revision"`
}

// owner decodes a lease key into its Owner: "node|addr" plus the epoch from the create revision.
func (kv etcdKV) owner() (Owner, error) {
	v, err := base64.StdEncoding.DecodeString(kv.Value)
	if err != nil {
		return Owner{}, err
	}
	node, addr, ok := strings.Cut(string(v), "|")
	if !ok {
		return Owner{}, fmt.Errorf("bad etcd owner value %q", v)
	}
	rev, err := strconv.ParseInt(kv.CreateRevision, 10, 64)
	if err != nil {
		return Owner{}, err
	}
	return Owner{Node: node, Addr: addr, Epoch: EtcdEpochBase + rev}, nil
}

// leaseID returns this core's etcd lease, granting one if there is none.
func (b *etcdBackend) leaseID(ctx context.Context) (string, error) {
	b.mu.Lock()
	id := b.lease
	b.mu.Unlock()
	if id != "" {
		return id, nil
	}
	var r struct {
		ID string `json:"ID"`
	}
	if err := b.call(ctx, "/v3/lease/grant", map[string]any{"TTL": int64(LeaseTTL / time.Second)}, &r); err != nil {
		return "", err
	}
	b.mu.Lock()
	b.lease, b.lastKeep = r.ID, time.Now()
	b.mu.Unlock()
	return r.ID, nil
}

// forget drops a lease id etcd no longer knows (it expired): the next acquire grants a new one.
func (b *etcdBackend) forget(id string) {
	b.mu.Lock()
	if b.lease == id {
		b.lease = ""
	}
	b.mu.Unlock()
}

// acquire puts the lease key only if it does not exist (compare create_revision = 0), attached to
// this core's etcd lease, in one transaction. The transaction's revision becomes the epoch.
func (b *etcdBackend) acquire(ctx context.Context, p int, node, addr string) (int64, bool, error) {
	id, err := b.leaseID(ctx)
	if err != nil {
		return 0, false, err
	}
	var r struct {
		Header struct {
			Revision string `json:"revision"`
		} `json:"header"`
		Succeeded bool `json:"succeeded"`
	}
	err = b.call(ctx, "/v3/kv/txn", map[string]any{
		"compare": []any{map[string]any{"key": b64(b.key(p)), "target": "CREATE", "result": "EQUAL", "create_revision": "0"}},
		"success": []any{map[string]any{"request_put": map[string]any{"key": b64(b.key(p)), "value": b64(node + "|" + addr), "lease": id}}},
	}, &r)
	if err != nil {
		if strings.Contains(err.Error(), "lease not found") {
			b.forget(id) // it expired (we were paused): a new one next time
		}
		return 0, false, err
	}
	if !r.Succeeded {
		return 0, false, nil
	}
	rev, err := strconv.ParseInt(r.Header.Revision, 10, 64)
	return EtcdEpochBase + rev, err == nil, err
}

// keepAlive renews this core's etcd lease at most twice per RenewEvery (one call covers every
// partition). It reports false when the lease is gone: every key on it is gone too.
func (b *etcdBackend) keepAlive(ctx context.Context) bool {
	b.mu.Lock()
	id, fresh := b.lease, time.Since(b.lastKeep) < RenewEvery/2
	b.mu.Unlock()
	if id == "" {
		return false
	}
	if fresh {
		return true
	}
	var r struct {
		Result struct {
			TTL string `json:"TTL"`
		} `json:"result"`
	}
	if err := b.call(ctx, "/v3/lease/keepalive", map[string]any{"ID": id}, &r); err != nil {
		return false
	}
	if ttl, _ := strconv.Atoi(r.Result.TTL); ttl <= 0 {
		b.forget(id)
		return false
	}
	b.mu.Lock()
	b.lastKeep = time.Now()
	b.mu.Unlock()
	return true
}

// get reads partition p's lease key.
func (b *etcdBackend) get(ctx context.Context, p int) (etcdKV, bool, error) {
	var r struct {
		KVs []etcdKV `json:"kvs"`
	}
	if err := b.call(ctx, "/v3/kv/range", map[string]any{"key": b64(b.key(p))}, &r); err != nil {
		return etcdKV{}, false, err
	}
	if len(r.KVs) == 0 {
		return etcdKV{}, false, nil
	}
	return r.KVs[0], true, nil
}

// renew keeps the etcd lease alive and confirms the key is still ours: same node and address,
// and the same create revision (a key re-created by someone else has a newer one).
func (b *etcdBackend) renew(ctx context.Context, p int, me Owner) (bool, error) {
	if !b.keepAlive(ctx) {
		return false, errors.New("etcd lease expired")
	}
	kv, ok, err := b.get(ctx, p)
	if err != nil || !ok {
		return false, err
	}
	o, err := kv.owner()
	return err == nil && o == me, err
}

// release deletes the key only if it is still the one we created (compare create_revision).
func (b *etcdBackend) release(ctx context.Context, p int, me Owner) error {
	var r struct{}
	return b.call(ctx, "/v3/kv/txn", map[string]any{
		"compare": []any{map[string]any{"key": b64(b.key(p)), "target": "CREATE", "result": "EQUAL",
			"create_revision": strconv.FormatInt(me.Epoch-EtcdEpochBase, 10)}},
		"success": []any{map[string]any{"request_delete_range": map[string]any{"key": b64(b.key(p))}}},
	}, &r)
}

// fenced only drops our lease if it is still there: etcd's revision can't go backwards, so a
// fenced etcd epoch always means a newer owner exists, never a lost counter (see redisBackend).
func (b *etcdBackend) fenced(ctx context.Context, p int, me Owner, _ int64) error {
	return b.release(ctx, p, me)
}

// owner reads who holds p.
func (b *etcdBackend) owner(ctx context.Context, p int) (Owner, bool, error) {
	kv, ok, err := b.get(ctx, p)
	if err != nil || !ok {
		return Owner{}, false, err
	}
	o, err := kv.owner()
	return o, err == nil, err
}

// owners reads every lease key in one range request over the prefix.
func (b *etcdBackend) owners(ctx context.Context) ([]Owner, error) {
	start := b.prefix + "owner/"
	end := start[:len(start)-1] + string(start[len(start)-1]+1) // the prefix's range end
	var r struct {
		KVs []etcdKV `json:"kvs"`
	}
	if err := b.call(ctx, "/v3/kv/range", map[string]any{"key": b64(start), "range_end": b64(end)}, &r); err != nil {
		return nil, err
	}
	out := make([]Owner, 0, len(r.KVs))
	for _, kv := range r.KVs {
		if o, err := kv.owner(); err == nil {
			out = append(out, o)
		}
	}
	return out, nil
}
