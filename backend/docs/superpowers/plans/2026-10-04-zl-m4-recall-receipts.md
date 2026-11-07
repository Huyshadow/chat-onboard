# ZL-M4 Recall + Receipts Implementation Plan

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../../architecture.md) for the current map.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a sender recall their own message within 24h, and show senders who has received and read their messages, without breaking v1 clients.

**Architecture:** A recall is an ordinary SEND with `kind: "recall"` that, in the owner's transaction, blanks the original row; everything after that (dedupe, dev_seq, outbox, fan-out, SYNC) is the existing message path. Receipts are per-user cursors max-merged into a Redis hash per conversation; when one moves, a RECEIPT is published (via the existing group-by-CS fan-out) only to the senders of the newly covered messages. The CS speaks v1 and v2 and rewrites recalls into readable text for v1 sockets.

**Tech Stack:** Go 1.25, pgx v5 (Postgres 17), go-redis v9 (Redis 7), stdlib `net/http`.

**Spec:** `docs/superpowers/specs/2026-10-04-zl-m4-recall-receipts.md` (decision numbers below refer to it).

## Global Constraints

- **Start only after ZL-M3 media is committed.** This plan's code is written against the ZL-M3 shapes (`messages.attachment`, `messages.media_id`, `Message.Attachment`, `msgColumns` ending in `attachment`). Task 0 checks it.
- Repo code style (design doc, overrides the global no-comment rule for this repo only): **every function has a comment** saying what it does, why, and which artifact node/edge it maps to.
- Frame type numbers are append-only: `Delivered = 14`, `Receipt = 15`. Never renumber.
- `ProtocolVersion = 2`; the CS accepts `1` and `2` (`MinProtocolVersion = 1`).
- Recall window: `24 * time.Hour`, checked against the **DB clock** (`now()`), never the core's.
- Placeholders shown to v1 clients: event → `(message #<ref_seq> recalled)`, original → `(message recalled)`.
- `DeliveredEvery = 500 * time.Millisecond` (client debounce).
- Error code `not_allowed`, HTTP 409, final.
- Test command (needs `docker compose up -d`):
  `export CHAT_PG=postgres://chat:chat@localhost:55442/chat CHAT_REDIS=localhost:56389 && go vet ./... && go test -p 1 -race ./...`
  (private containers `zl-m4-postgres` / `zl-m4-redis` for this branch, so another session's test run can't truncate ours; the README's 55432/56379 are the shared ones)

## Review Focus

1. A recall SEND that lands on a non-owner core and is forwarded → the owner's `not_allowed` must reach the client as `not_allowed`, not `bad_request` or `retry` (a `retry` would make the client resend it forever). Test: Task 2 `TestRecallForwardedKeepsNotAllowed`.
2. A recall delivered by the **sweeper** (fast path died) → `ClaimStale`'s own column list must carry `kind`/`ref_seq`/`recalled`, or receivers get an empty normal message. Test: Task 1 `TestClaimStaleCarriesRecall`.
3. A v1 client that **SYNCs** a conversation containing a recall → placeholders, not an empty bubble (the SYNC path is separate code from DELIVER). Test: Task 3 `TestV1SeesRecallAsText` (SYNC half).
4. `READ`/`DELIVERED` with a bogus huge `up_to_seq` → clamped before it reaches the receipt hash, or one bad frame shows "read" on every future message. Test: Task 5 `TestReceiptCursorClamped`.
5. A user's cursor moving over **only their own** messages → no RECEIPT to themselves. Test: Task 5 `TestReceiptGoesOnlyToSenders` (last step).

---

### Task 0: Preflight

**Files:** none.

- [ ] **Step 1: Confirm ZL-M3 is committed and the tree is clean**

Run: `git status --short && git log --oneline -3`
Expected: no `M`/`??` entries except `docs/superpowers/specs/2026-10-04-zl-m4-recall-receipts.md` and this plan; the top commit is ZL-M3 media. If media is still uncommitted, STOP: another session owns those files.

- [ ] **Step 2: Branch from the media commit**

```bash
git switch -c zl-m4-recall-receipts
```

- [ ] **Step 3: Confirm the suite is green before touching anything**

Run: the test command from Global Constraints.
Expected: PASS. If anything fails, it belongs to ZL-M3; report it rather than fixing it here.

- [ ] **Step 4: Re-check the shapes this plan assumes**

Run: `grep -n "msgColumns =\|func scanMessage\|m.attachment" internal/store/store.go`
Expected: `msgColumns` ends in `created_at, attachment`; `ClaimStale` selects `... m.created_at, m.attachment`. If ZL-M3 changed these, adapt Task 1's column lists to append **after** whatever is there.

- [ ] **Step 5: Commit the spec and plan**

```bash
git add docs/superpowers/specs/2026-10-04-zl-m4-recall-receipts.md docs/superpowers/plans/2026-10-04-zl-m4-recall-receipts.md
git commit -m "docs: ZL-M4 spec (recall + receipts) and plan"
```

---

### Task 1: Recall in the store

**Files:**
- Modify: `migrations/001_init.sql` (append)
- Modify: `internal/proto/messages.go` (`SendMsg`, `Message`, error codes)
- Modify: `internal/store/store.go` (`NewMessage`, `msgColumns`, `scanMessage`, `Append`, `ClaimStale`)
- Create: `internal/store/recall.go`
- Test: `internal/store/recall_test.go`

**Interfaces:**
- Produces: `proto.KindRecall = "recall"`; `proto.CodeNotAllowed = "not_allowed"`; `SendMsg.Kind string`, `SendMsg.RefSeq int64`; `Message.Kind string`, `Message.RefSeq int64`, `Message.Recalled bool`; `store.NewMessage.Kind string`, `store.NewMessage.RefSeq int64`; `store.ErrNotAllowed`; `store.RecallWindow`.

- [ ] **Step 1: Write the failing tests**

`internal/store/recall_test.go`:

```go
package store

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/proto"
)

// recall builds alice's (phone) recall of seq ref in conv 1, to be stored at seq.
func recall(seq, ref int64, clientID string) NewMessage {
	m := msg(seq, 1, clientID)
	m.Body, m.Kind, m.RefSeq = "", proto.KindRecall, ref
	return m
}

// TestRecallBlanksOriginal (decisions 1-3): the recall is its own row, the original loses its
// text AND its attachment, other members lose the file, the owner keeps it, and a retry of the
// recall is a duplicate, not a refusal (decision 6).
func TestRecallBlanksOriginal(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	m, err := st.CreateMedia(ctx, Media{ID: uuid.NewString(), Owner: "alice", SHA256: "rc",
		Size: 1, Mime: "image/png", Name: "a.png", ChunkSize: 524288})
	must(t, err)
	must(t, st.CompleteMedia(ctx, m.ID))
	orig := msg(1, 1, "o-1")
	orig.Body = "secret"
	orig.Attachment = &proto.Attachment{MediaID: m.ID, Name: "a.png", Size: 1, Mime: "image/png", SHA256: "rc"}
	if _, _, err := st.Append(ctx, orig); err != nil {
		t.Fatal(err)
	}

	ev, dup, err := st.Append(ctx, recall(2, 1, "r-1"))
	if err != nil || dup {
		t.Fatalf("recall: dup=%v err=%v", dup, err)
	}
	if ev.Kind != proto.KindRecall || ev.RefSeq != 1 || ev.Body != "" || ev.Recalled {
		t.Fatalf("event = %+v, want kind recall, ref 1, empty body", ev)
	}
	page, err := st.Range(ctx, 1, 0, 10)
	must(t, err)
	if len(page) != 2 {
		t.Fatalf("range = %+v, want 2 rows", page)
	}
	if o := page[0]; !o.Recalled || o.Body != "" || o.Attachment != nil || o.Kind != "" {
		t.Fatalf("original = %+v, want recalled, blank, no attachment, normal kind", o)
	}
	if ok, _ := st.CanReadMedia(ctx, m.ID, "bob"); ok {
		t.Fatal("bob can still read a file whose only message was recalled")
	}
	if ok, _ := st.CanReadMedia(ctx, m.ID, "alice"); !ok {
		t.Fatal("the owner lost access to her own upload")
	}
	again, dup, err := st.Append(ctx, recall(3, 1, "r-1"))
	if err != nil || !dup || again.Seq != 2 {
		t.Fatalf("retry of recall: seq=%d dup=%v err=%v, want the original seq 2 as dup", again.Seq, dup, err)
	}
}

// TestRecallRefused (decision 4): someone else's message, an unknown seq, a message older than
// 24h, a recall row, and an already-recalled message are all ErrNotAllowed, and none of them
// writes a row.
func TestRecallRefused(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	bobs := msg(1, 1, "b-1")
	bobs.SenderUser, bobs.SenderDevice = "bob", "pc"
	for _, m := range []NewMessage{bobs, msg(2, 1, "a-2"), msg(3, 1, "a-3")} {
		if _, _, err := st.Append(ctx, m); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := st.pool.Exec(ctx,
		`UPDATE messages SET created_at = now() - interval '25 hours' WHERE conv_id = 1 AND seq = 2`); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.Append(ctx, recall(4, 3, "r-4")); err != nil {
		t.Fatalf("valid recall: %v", err)
	}

	for _, c := range []struct {
		name string
		ref  int64
	}{{"bob's message", 1}, {"unknown seq", 99}, {"older than 24h", 2}, {"a recall row", 4}, {"already recalled", 3}} {
		_, _, err := st.Append(ctx, recall(5, c.ref, "x-"+c.name))
		if !errors.Is(err, ErrNotAllowed) {
			t.Errorf("%s: err = %v, want ErrNotAllowed", c.name, err)
		}
	}
	if max, _ := st.MaxSeq(ctx, 1); max != 4 {
		t.Fatalf("max seq = %d, want 4 (no refused recall was written)", max)
	}
}

// TestRecallConcurrent (decision 7): alice's phone and laptop recall the same message at the
// same moment. The row lock makes one wait; it then sees recalled_at and is refused.
func TestRecallConcurrent(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "o-1")); err != nil {
		t.Fatal(err)
	}
	phone, pc := recall(2, 1, "r-phone"), recall(2, 1, "r-pc")
	pc.SenderDevice = "pc"
	errs := make([]error, 2)
	var wg sync.WaitGroup
	for i, m := range []NewMessage{phone, pc} {
		wg.Go(func() { _, _, errs[i] = st.Append(ctx, m) })
	}
	wg.Wait()
	ok, refused := 0, 0
	for _, err := range errs {
		switch {
		case err == nil:
			ok++
		case errors.Is(err, ErrNotAllowed):
			refused++
		default:
			t.Fatalf("unexpected error: %v", err)
		}
	}
	if ok != 1 || refused != 1 {
		t.Fatalf("ok=%d refused=%d, want exactly one of each", ok, refused)
	}
}

// TestClaimStaleCarriesRecall (Review Focus #2): when the sweeper delivers a recall, the
// message it hands to fan-out must still say kind recall / ref_seq, and the original must
// arrive blank and marked, or receivers would show an empty normal message.
func TestClaimStaleCarriesRecall(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "o-1")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.Append(ctx, recall(2, 1, "r-1")); err != nil {
		t.Fatal(err)
	}
	got := map[int64]proto.Message{}
	if _, err := st.ClaimStale(ctx, 0, 10, func(m proto.Message) error { got[m.Seq] = m; return nil }); err != nil {
		t.Fatal(err)
	}
	if ev := got[2]; ev.Kind != proto.KindRecall || ev.RefSeq != 1 {
		t.Fatalf("swept event = %+v, want kind recall ref 1", ev)
	}
	if o := got[1]; !o.Recalled || o.Body != "" {
		t.Fatalf("swept original = %+v, want recalled and blank", o)
	}
}
```

- [ ] **Step 2: Run them to verify they fail**

Run: `go test -p 1 ./internal/store/ -run 'Recall|ClaimStaleCarries'`
Expected: compile errors (`proto.KindRecall`, `NewMessage.Kind`, `ErrNotAllowed` undefined).

- [ ] **Step 3: Schema**

Append to `migrations/001_init.sql`:

```sql
-- Recall (ZL-M4). A recall is a row of its own (kind 'recall', ref_seq = the recalled seq), so
-- it is ordered, deduped and fanned out like any message. The original keeps its seq and
-- server_msg_id but loses body and attachment; recalled_at says it happened.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS kind        text        NOT NULL DEFAULT 'msg';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS ref_seq     bigint;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS recalled_at timestamptz;

-- Database backstop for "a message is recalled at most once", like messages_dev_seq_u for
-- ordering: the row lock in store.Append is the normal guard, this catches an owner handover.
CREATE UNIQUE INDEX IF NOT EXISTS messages_recall_once
    ON messages (conv_id, ref_seq) WHERE kind = 'recall';
```

- [ ] **Step 4: Wire types**

In `internal/proto/messages.go`, add to `SendMsg` (after `Attachment`):

```go
	// Kind and RefSeq (ZL-M4): kind "recall" withdraws the sender's own message RefSeq. It is a
	// SEND in every other way, so it gets dedupe, dev_seq order and the outbox for free.
	Kind   string `json:"kind,omitempty"`
	RefSeq int64  `json:"ref_seq,omitempty"`
```

Add to `Message` (after `Attachment`):

```go
	Kind     string `json:"kind,omitempty"`     // "recall" or omitted (a normal message)
	RefSeq   int64  `json:"ref_seq,omitempty"`  // on a recall: the seq it withdrew
	Recalled bool   `json:"recalled,omitempty"` // on an original: recalled, body and attachment are gone
```

Add below `ProtocolVersion`:

```go
// KindRecall is SendMsg.Kind / Message.Kind for a recall (ZL-M4). A normal message has no
// kind on the wire, so v1 frames are byte-for-byte unchanged.
const KindRecall = "recall"
```

Add to the error code block:

```go
	CodeNotAllowed = "not_allowed" // final: a recall the rules refuse (not yours, >24h, twice, unknown)
```

- [ ] **Step 5: Store**

`internal/store/recall.go`:

```go
package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// RecallWindow is how long after sending a message its sender may recall it (spec decision 4).
const RecallWindow = 24 * time.Hour

// ErrNotAllowed means a recall broke a rule: not the caller's message, older than
// RecallWindow, already recalled, itself a recall, or no such seq in this conversation. One
// error for all of them, so a refusal doesn't reveal whether seq N exists.
var ErrNotAllowed = errors.New("store: recall not allowed")

// kindMsg is how a normal message is stored. On the wire it is "" (omitted).
const kindMsg = "msg"

// storedKind maps the wire kind to the column value.
func storedKind(k string) string {
	if k == "" {
		return kindMsg
	}
	return k
}

// lockRecallable locks the message a recall points at and checks the recall rules in the same
// statement (decision 7). FOR UPDATE makes two concurrent recalls of one message take turns:
// the second one waits, then sees recalled_at and is refused. The 24h test uses the database
// clock, so cores with skewed clocks agree.
func lockRecallable(ctx context.Context, tx pgx.Tx, m NewMessage) error {
	var ok bool
	err := tx.QueryRow(ctx,
		`SELECT sender_user = $3 AND kind = 'msg' AND recalled_at IS NULL
		        AND created_at > now() - make_interval(secs => $4)
		   FROM messages WHERE conv_id = $1 AND seq = $2
		    FOR UPDATE`,
		m.ConvID, m.RefSeq, m.SenderUser, RecallWindow.Seconds()).Scan(&ok)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !ok) {
		return ErrNotAllowed
	}
	return err
}

// blankRecalled empties the original in the recall's transaction (decision 2). Clearing
// media_id is what revokes other members' download access (decision 3): ZL-M3 grants it
// through "a message in your conversation references this file".
func blankRecalled(ctx context.Context, tx pgx.Tx, m NewMessage) error {
	_, err := tx.Exec(ctx,
		`UPDATE messages SET body = '', attachment = NULL, media_id = NULL, recalled_at = now()
		  WHERE conv_id = $1 AND seq = $2`, m.ConvID, m.RefSeq)
	return err
}
```

In `internal/store/store.go`:

1. Add to `NewMessage`:

```go
	Kind         string            // "" = normal message, proto.KindRecall = recall of RefSeq (ZL-M4)
	RefSeq       int64
```

2. Replace `msgColumns` and `scanMessage`:

```go
const msgColumns = `conv_id, seq, server_msg_id, sender_user, sender_device, body, created_at, attachment,
	kind, COALESCE(ref_seq, 0), recalled_at IS NOT NULL`

// scanMessage turns one row (in msgColumns order) into the wire Message. A NULL attachment
// leaves Message.Attachment nil and kind 'msg' becomes "", so a normal text message encodes
// exactly as it did in v1.
func scanMessage(row pgx.Row) (proto.Message, error) {
	var m proto.Message
	var id uuid.UUID
	var at time.Time
	var kind string
	err := row.Scan(&m.ConvID, &m.Seq, &id, &m.Sender, &m.SenderDevice, &m.Body, &at, &m.Attachment,
		&kind, &m.RefSeq, &m.Recalled)
	m.ServerMsgID = id.String()
	m.TS = at.UnixMilli()
	if kind != kindMsg {
		m.Kind = kind
	}
	return m, err
}
```

3. In `Append`, after the dev_seq block and before the fencing `UPDATE`:

```go
	if m.Kind == proto.KindRecall {
		if err := lockRecallable(ctx, tx, m); err != nil {
			return proto.Message{}, false, err
		}
	}
```

4. In `Append`, replace the INSERT with (adds `kind`, `ref_seq`):

```go
	var refSeq any
	if m.RefSeq > 0 {
		refSeq = m.RefSeq
	}
	out, err := scanMessage(tx.QueryRow(ctx,
		`INSERT INTO messages (conv_id, seq, server_msg_id, sender_user, sender_device,
		                       client_msg_id, body, epoch, dev_seq, inc, media_id, attachment, kind, ref_seq)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
		 RETURNING `+msgColumns,
		m.ConvID, m.Seq, id, m.SenderUser, m.SenderDevice, m.ClientMsgID, m.Body, m.Epoch, m.DevSeq, m.Inc,
		mediaID, m.Attachment, storedKind(m.Kind), refSeq))
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.ConstraintName == "messages_recall_once" {
		return proto.Message{}, false, ErrNotAllowed
	}
	if err != nil {
		return proto.Message{}, false, err
	}
	if m.Kind == proto.KindRecall {
		if err := blankRecalled(ctx, tx, m); err != nil {
			return proto.Message{}, false, err
		}
	}
```

Add `"github.com/jackc/pgx/v5/pgconn"` to the imports. Add one line to `Append`'s doc comment list between steps 2 and 3: `2b. Recall rules (ZL-M4): a recall locks its target and checks it (lockRecallable); after the insert, the target is blanked (blankRecalled).`

5. Every `scanMessage` caller must select the new columns. Run `grep -n "scanMessage(" internal/store/*.go`: callers using `msgColumns` are done; `ClaimStale` has its own list. Extend it after `m.attachment`:

```sql
m.kind, COALESCE(m.ref_seq, 0), m.recalled_at IS NOT NULL
```

- [ ] **Step 6: Run the tests**

Run: `go test -p 1 ./internal/store/`
Expected: PASS (new and existing).

- [ ] **Step 7: Commit**

```bash
git add migrations/001_init.sql internal/proto/messages.go internal/store/
git commit -m "feat(store): recall blanks the original in the owner's transaction (ZL-M4)"
```

---

### Task 2: Recall through the router

**Files:**
- Modify: `internal/sequencer/sequencer.go` (`Input`, the `store.NewMessage{...}` literal in `Append`)
- Modify: `internal/router/router.go` (`handleSend`, `sequence`, `forward`, new `validSend`)
- Test: `internal/router/recall_test.go`

**Interfaces:**
- Consumes: Task 1's `proto.KindRecall`, `proto.CodeNotAllowed`, `store.ErrNotAllowed`, `SendMsg.Kind/RefSeq`.
- Produces: `POST /send` answers a refused recall with 409 `{code:"not_allowed", ref}`, also when forwarded.

- [ ] **Step 1: Write the failing tests**

`internal/router/recall_test.go`:

```go
package router

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/huydang/backend/internal/proto"
)

// postErr is post for a request that must fail: it returns the status and the ERROR body.
func postErr(t *testing.T, base, path, user, device string, in any) (int, proto.ErrorMsg) {
	t.Helper()
	body, _ := json.Marshal(in)
	req, _ := http.NewRequest(http.MethodPost, base+path, bytes.NewReader(body))
	req.Header.Set(HeaderUser, user)
	req.Header.Set(HeaderDevice, device)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var e proto.ErrorMsg
	json.NewDecoder(resp.Body).Decode(&e)
	return resp.StatusCode, e
}

// recallOf is alice's recall SEND for ref.
func recallOf(id string, ref int64) proto.SendMsg {
	return proto.SendMsg{ConvID: 1, ClientMsgID: id, Kind: proto.KindRecall, RefSeq: ref}
}

// TestRecallOverHTTP: a recall is ACKed with its own seq, a SYNC shows the blanked original and
// the event, and refusals are 409 not_allowed carrying the client_msg_id.
func TestRecallOverHTTP(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "a-1", Body: "oops"}, nil)
	post(t, srv.URL, "/send", "bob", "pc", proto.SendMsg{ConvID: 1, ClientMsgID: "b-1", Body: "hi"}, nil)

	var ack proto.AckMsg
	if code := post(t, srv.URL, "/send", "alice", "phone", recallOf("r-1", 1), &ack); code != http.StatusOK || ack.Seq != 3 {
		t.Fatalf("recall: status %d ack %+v, want 200 seq 3", code, ack)
	}
	var page proto.SyncResultMsg
	post(t, srv.URL, "/sync", "bob", "pc", proto.SyncMsg{ConvID: 1}, &page)
	if len(page.Messages) != 3 || !page.Messages[0].Recalled || page.Messages[0].Body != "" ||
		page.Messages[2].Kind != proto.KindRecall || page.Messages[2].RefSeq != 1 {
		t.Fatalf("sync = %+v, want blank original, bob's msg, recall event", page.Messages)
	}
	if code, er := postErr(t, srv.URL, "/send", "alice", "phone", recallOf("r-2", 2)); code != http.StatusConflict ||
		er.Code != proto.CodeNotAllowed || er.Ref != "r-2" {
		t.Fatalf("recalling bob's msg: %d %+v, want 409 not_allowed ref r-2", code, er)
	}
}

// TestRecallMalformed: shapes that are wrong before any rule applies are 400 bad_request.
func TestRecallMalformed(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	bad := []proto.SendMsg{
		{ConvID: 1, ClientMsgID: "m-1", Kind: proto.KindRecall},                        // no ref_seq
		{ConvID: 1, ClientMsgID: "m-2", Kind: proto.KindRecall, RefSeq: 1, Body: "x"},  // text on a recall
		{ConvID: 1, ClientMsgID: "m-3", Kind: "edit", RefSeq: 1},                       // unknown kind
		{ConvID: 1, ClientMsgID: "m-4", Body: "hi", RefSeq: 1},                         // ref_seq without kind
	}
	for _, m := range bad {
		if code, _ := postErr(t, srv.URL, "/send", "alice", "phone", m); code != http.StatusBadRequest {
			t.Errorf("%+v: status %d, want 400", m, code)
		}
	}
}

// TestRecallForwardedKeepsNotAllowed (Review Focus #1): core-2 doesn't own the partition and
// forwards. The owner's not_allowed must come back as not_allowed: a "retry" would make the
// client resend a hopeless recall forever, a "bad_request" would mislabel it.
func TestRecallForwardedKeepsNotAllowed(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	_, leases1 := e.startCore(t, "core-1")
	srv2, leases2 := e.startCore(t, "core-2")
	leases1.Tick(ctx)
	leases2.Tick(ctx)
	post(t, srv2.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "a-1", Body: "hi"}, nil)

	if code, er := postErr(t, srv2.URL, "/send", "bob", "pc",
		proto.SendMsg{ConvID: 1, ClientMsgID: "r-1", Kind: proto.KindRecall, RefSeq: 1}); code != http.StatusConflict ||
		er.Code != proto.CodeNotAllowed || er.Ref != "r-1" {
		t.Fatalf("forwarded refusal: %d %+v, want 409 not_allowed ref r-1", code, er)
	}
}
```

- [ ] **Step 2: Run them to verify they fail**

Run: `go test -p 1 ./internal/router/ -run Recall`
Expected: FAIL — the recall is stored as an empty normal message (the sequencer drops `Kind`), and malformed shapes are accepted.

- [ ] **Step 3: Sequencer pass-through**

In `internal/sequencer/sequencer.go`, add to `Input` after `Attachment`:

```go
	Kind         string // ZL-M4: "" or proto.KindRecall
	RefSeq       int64
```

and in `Append`'s `store.NewMessage{...}` literal add `Kind: in.Kind, RefSeq: in.RefSeq,` after `Attachment: in.Attachment,`.

- [ ] **Step 4: Router**

In `internal/router/router.go`, add:

```go
// validSend reports whether a SEND is well-formed before any lookup. A recall carries only its
// target: text or a file on a recall would be content that nothing could ever recall.
func validSend(in proto.SendMsg) bool {
	if in.ConvID <= 0 || in.ClientMsgID == "" || len(in.Body) > MaxBody || strings.ContainsRune(in.Body, 0) {
		return false
	}
	switch in.Kind {
	case "":
		return in.RefSeq == 0 && (in.Body != "" || in.Attachment != nil) &&
			(in.Attachment == nil || ValidFileName(in.Attachment.Name))
	case proto.KindRecall:
		return in.RefSeq > 0 && in.Body == "" && in.Attachment == nil
	}
	return false
}
```

In `handleSend`, replace the decode condition with:

```go
	if !ok || json.NewDecoder(io.LimitReader(r.Body, proto.MaxFrame)).Decode(&in) != nil || !validSend(in) {
```

and right after the `OutOfOrderError` block add:

```go
	if errors.Is(err, store.ErrNotAllowed) {
		writeErr(w, http.StatusConflict, proto.CodeNotAllowed, in.ClientMsgID)
		return
	}
```

In `sequence`, add `Kind: in.Kind, RefSeq: in.RefSeq,` to the `sequencer.Input{...}` literal.

In `forward`, inside `case http.StatusConflict, http.StatusBadRequest:` after the `CodeOutOfOrder` check:

```go
		if e.Code == proto.CodeNotAllowed {
			return proto.AckMsg{}, store.ErrNotAllowed
		}
```

- [ ] **Step 5: Run the tests**

Run: `go test -p 1 ./internal/router/ ./internal/sequencer/`
Expected: PASS (new and existing, including `TestSendWithAttachment`'s "no body and no attachment → 400").

- [ ] **Step 6: Commit**

```bash
git add internal/sequencer/sequencer.go internal/router/
git commit -m "feat(router): recall over SEND with 409 not_allowed, kept across forwarding"
```

---

### Task 3: Protocol v2 at the CS (v1 keeps working)

**Files:**
- Modify: `internal/proto/messages.go` (`ProtocolVersion`, `MinProtocolVersion`)
- Create: `internal/cs/compat.go`
- Modify: `internal/cs/session.go` (`session.v`, `newSession`)
- Modify: `internal/cs/cs.go` (`handle`, `deliverLoop`, `relay`)
- Test: `internal/cs/cs_test.go` (helper), `internal/cs/compat_test.go`

**Interfaces:**
- Consumes: Task 1's `Message.Kind/RefSeq/Recalled`, `SendMsg.Kind`.
- Produces: `proto.ProtocolVersion = 2`, `proto.MinProtocolVersion = 1`; `session.v int`; `forV1(proto.Message) proto.Message`; test helper `dialV(t, addr, user, device string, v int) *client`.

- [ ] **Step 1: Write the failing tests**

In `internal/cs/cs_test.go`, turn `dial` into a wrapper:

```go
// dial connects with the current protocol version and completes the HELLO handshake.
func dial(t *testing.T, addr, user, device string) *client {
	t.Helper()
	return dialV(t, addr, user, device, proto.ProtocolVersion)
}

// dialV is dial speaking protocol version v, for tests of old clients.
func dialV(t *testing.T, addr, user, device string, v int) *client {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	c := &client{t: t, conn: conn}
	c.write(proto.Hello, proto.HelloMsg{V: v, User: user, Device: device})
	var ok proto.HelloOKMsg
	c.expect(proto.HelloOK, &ok)
	// ZL-M3: HELLO_OK also says where the media service is, so the client never needs it configured.
	if ok.Node != "cs-1" || ok.Media != "http://media.test" {
		t.Fatalf("HELLO_OK = %+v, want node cs-1 and media http://media.test", ok)
	}
	return c
}

// none asserts no frame arrives within wait.
func (c *client) none(wait time.Duration) {
	c.t.Helper()
	c.conn.SetReadDeadline(time.Now().Add(wait))
	if typ, body, err := proto.ReadFrame(c.conn); err == nil {
		c.t.Fatalf("unexpected %v %s", typ, body)
	}
}
```

Note: `none` leaves the connection unusable after a timeout (a partial read may have happened). Only call it last in a test, on a socket you won't read again.

`internal/cs/compat_test.go`:

```go
package cs

import (
	"net"
	"testing"
	"time"

	"github.com/huydang/backend/internal/proto"
)

// TestV1SeesRecallAsText (Review Focus #3): bob's client predates recall. He must see readable
// placeholders, on DELIVER and on SYNC, never an empty bubble; and he may not send a recall.
func TestV1SeesRecallAsText(t *testing.T) {
	addr := startStack(t)
	alice := dial(t, addr, "alice", "phone")
	bob := dialV(t, addr, "bob", "pc", 1)

	alice.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "c-1", Body: "secret"})
	alice.expect(proto.Ack, &proto.AckMsg{})
	bob.expect(proto.Deliver, &proto.Message{})

	alice.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "r-1", Kind: proto.KindRecall, RefSeq: 1})
	alice.expect(proto.Ack, &proto.AckMsg{})
	var ev proto.Message
	bob.expect(proto.Deliver, &ev)
	if ev.Body != "(message #1 recalled)" || ev.Kind != "" || ev.RefSeq != 0 {
		t.Fatalf("v1 DELIVER = %+v, want placeholder text, no kind", ev)
	}

	bob.write(proto.Sync, proto.SyncMsg{ConvID: 1})
	var page proto.SyncResultMsg
	bob.expect(proto.SyncResult, &page)
	if len(page.Messages) != 2 || page.Messages[0].Body != "(message recalled)" || page.Messages[0].Recalled ||
		page.Messages[1].Body != "(message #1 recalled)" || page.Messages[1].Kind != "" {
		t.Fatalf("v1 SYNC = %+v, want both placeholders and no v2 fields", page.Messages)
	}

	bob.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "r-2", Kind: proto.KindRecall, RefSeq: 1})
	var e proto.ErrorMsg
	bob.expect(proto.Error, &e)
	if e.Code != proto.CodeBadRequest || e.Ref != "r-2" {
		t.Fatalf("v1 recall: %+v, want bad_request ref r-2", e)
	}
}

// TestHelloVersionRange: versions outside [MinProtocolVersion, ProtocolVersion] are refused.
func TestHelloVersionRange(t *testing.T) {
	addr := startStack(t)
	for _, v := range []int{0, proto.ProtocolVersion + 1} {
		conn, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		proto.WriteFrame(conn, proto.Hello, proto.HelloMsg{V: v, User: "alice", Device: "phone"})
		conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		typ, _, err := proto.ReadFrame(conn)
		conn.Close()
		if err != nil || typ != proto.Error {
			t.Errorf("v=%d: got %v err %v, want ERROR", v, typ, err)
		}
	}
}
```

- [ ] **Step 2: Run them to verify they fail**

Run: `go test -p 1 ./internal/cs/ -run 'V1Sees|HelloVersion'`
Expected: FAIL — the v1 HELLO is accepted only because `ProtocolVersion` is still 1, and bob gets an empty body.

- [ ] **Step 3: Version constants**

In `internal/proto/messages.go`:

```go
// ProtocolVersion is sent in HELLO. A server that sees a version it doesn't speak can
// refuse cleanly instead of misreading frames (spec: bump `v` on any shape change).
// v2 (ZL-M4): recall (kind/ref_seq/recalled), DELIVERED and RECEIPT frames.
const ProtocolVersion = 2

// MinProtocolVersion is the oldest version the CS still accepts. v1 sockets get recalls
// rewritten as text and no receipts (cs/compat.go).
const MinProtocolVersion = 1
```

- [ ] **Step 4: Session version + compat**

In `internal/cs/session.go`, add `v int // protocol version from HELLO` to `session`, and change `newSession`:

```go
func newSession(conn net.Conn, user, device string, v int) *session {
	return &session{conn: conn, user: user, device: device, v: v,
		out: make(chan outFrame, OutboxSize), done: make(chan struct{})}
}
```

`internal/cs/compat.go`:

```go
package cs

import (
	"fmt"

	"github.com/huydang/backend/internal/proto"
)

// forV1 rewrites a message for a v1 socket, which knows nothing of recalls. Without this an
// old client shows a recall as an empty bubble, and a recalled original as another one. The
// rewrite happens on the CS, the only place that knows each socket's version.
func forV1(m proto.Message) proto.Message {
	switch {
	case m.Kind == proto.KindRecall:
		m.Body = fmt.Sprintf("(message #%d recalled)", m.RefSeq)
		m.Kind, m.RefSeq = "", 0
	case m.Recalled:
		m.Body, m.Recalled = "(message recalled)", false
	}
	return m
}

// syncForV1 applies forV1 to a SYNC page.
func syncForV1(r *proto.SyncResultMsg) {
	for i := range r.Messages {
		r.Messages[i] = forV1(r.Messages[i])
	}
}
```

- [ ] **Step 5: CS wiring**

In `internal/cs/cs.go`:

1. `handle`: replace `hello.V != proto.ProtocolVersion` with `hello.V < proto.MinProtocolVersion || hello.V > proto.ProtocolVersion`, and `newSession(conn, hello.User, hello.Device)` with `newSession(conn, hello.User, hello.Device, hello.V)`.

2. `deliverLoop`, inner loop:

```go
		for _, t := range env.Targets {
			if sess := s.lookup(t.User, t.Device); sess != nil {
				m := env.Msg
				if sess.v < 2 {
					m = forV1(m)
				}
				sess.enqueue(proto.Deliver, m)
			}
		}
```

3. `relay`: replace the `SendMsg` check and the final enqueue:

```go
	if m, ok := req.(*proto.SendMsg); ok {
		ref = m.ClientMsgID
		if m.Kind != "" && sess.v < 2 {
			sess.enqueue(proto.Error, proto.ErrorMsg{Code: proto.CodeBadRequest, Ref: ref, Message: "kind needs protocol v2"})
			return
		}
	}
```

```go
	if r, ok := reply.(*proto.SyncResultMsg); ok && sess.v < 2 {
		syncForV1(r)
	}
	if replyType != 0 {
		sess.enqueue(replyType, reply)
	}
```

- [ ] **Step 6: Run the tests**

Run: `go test -p 1 ./internal/cs/ ./internal/cli/`
Expected: PASS. (zcli now sends `v: 2` automatically through `proto.ProtocolVersion`.)

- [ ] **Step 7: Commit**

```bash
git add internal/proto/messages.go internal/cs/
git commit -m "feat(cs): protocol v2; v1 sockets see recalls as text"
```

---

### Task 4: Receipt cursors (Redis) and sender lookup (Postgres)

**Files:**
- Modify: `internal/proto/messages.go` (`ReceiptMsg`)
- Create: `internal/inbox/receipts.go`
- Test: `internal/inbox/receipts_test.go`
- Modify: `internal/store/store.go` (`SendersIn`)
- Test: `internal/store/recall_test.go` (append `TestSendersIn`)

**Interfaces:**
- Produces:
  - `proto.ReceiptMsg{ConvID int64; User string; DeliveredSeq, ReadSeq int64}`
  - `inbox.CursorMove{DeliveredFrom, DeliveredTo, ReadFrom, ReadTo int64}` with `Moved() bool` and `Range() (lo, hi int64)`
  - `(*inbox.Inbox).MoveReceipts(ctx, user string, conv, delivered, read int64) (CursorMove, error)`
  - `(*inbox.Inbox).Receipts(ctx, conv int64) ([]proto.ReceiptMsg, error)` — sorted by user
  - `(*store.Store).SendersIn(ctx, convID, from, to int64, except string) ([]string, error)` — sorted

- [ ] **Step 1: Write the failing tests**

`internal/inbox/receipts_test.go`:

```go
package inbox

import (
	"context"
	"testing"

	"github.com/huydang/backend/internal/proto"
	"github.com/huydang/backend/internal/testenv"
)

// TestReceiptCursorsMaxMerge (decisions 13-15): cursors only grow, read implies delivered, and
// each call reports where the cursors were, so the caller knows which seqs just changed.
func TestReceiptCursorsMaxMerge(t *testing.T) {
	ctx := context.Background()
	ib := New(testenv.Redis(t))

	mv, err := ib.MoveReceipts(ctx, "bob", 1, 10, 0)
	must(t, err)
	if mv != (CursorMove{0, 10, 0, 0}) || !mv.Moved() {
		t.Fatalf("first DELIVERED = %+v, want delivered 0→10", mv)
	}
	mv, err = ib.MoveReceipts(ctx, "bob", 1, 5, 0)
	must(t, err)
	if mv.Moved() || mv.DeliveredTo != 10 {
		t.Fatalf("late DELIVERED 5 = %+v, want no move, delivered stays 10", mv)
	}
	mv, err = ib.MoveReceipts(ctx, "bob", 1, 0, 12)
	must(t, err)
	if mv != (CursorMove{10, 12, 0, 12}) {
		t.Fatalf("READ 12 = %+v, want delivered 10→12 and read 0→12", mv)
	}
	if lo, hi := mv.Range(); lo != 0 || hi != 12 {
		t.Fatalf("range = (%d, %d], want (0, 12]: seqs 1-10 just became read", lo, hi)
	}

	must(t, func() error { _, err := ib.MoveReceipts(ctx, "carol", 1, 3, 0); return err }())
	got, err := ib.Receipts(ctx, 1)
	must(t, err)
	want := []proto.ReceiptMsg{{ConvID: 1, User: "bob", DeliveredSeq: 12, ReadSeq: 12}, {ConvID: 1, User: "carol", DeliveredSeq: 3}}
	if len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("receipts = %+v, want %+v", got, want)
	}
}
```

Append to `internal/store/recall_test.go`:

```go
// TestSendersIn (decision 16): the people a receipt for (from, to] concerns are the distinct
// senders of normal messages there, minus the reader. A recall row adds nobody; a recalled
// original keeps kind 'msg', so its sender still counts.
func TestSendersIn(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	in2 := func(seq int64, user, id string) NewMessage {
		return NewMessage{ConvID: 2, Seq: seq, Epoch: 1, Partition: 2, SenderUser: user,
			SenderDevice: "pc", ClientMsgID: id, Body: "x"}
	}
	carolRecalls4 := in2(5, "carol", "r-5")
	carolRecalls4.Body, carolRecalls4.Kind, carolRecalls4.RefSeq = "", proto.KindRecall, 4
	for _, m := range []NewMessage{in2(1, "alice", "1"), in2(2, "bob", "2"), in2(3, "alice", "3"),
		in2(4, "carol", "4"), carolRecalls4} {
		if _, _, err := st.Append(ctx, m); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range []struct {
		from, to int64
		except   string
		want     string
	}{
		{0, 5, "carol", "alice,bob"},
		{2, 5, "bob", "alice,carol"}, // seq 4 was recalled but is still carol's 'msg'
		{0, 5, "alice", "bob,carol"},
		{4, 5, "alice", ""},          // only the recall row: nobody to tell
	} {
		got, err := st.SendersIn(ctx, 2, c.from, c.to, c.except)
		must(t, err)
		if s := strings.Join(got, ","); s != c.want {
			t.Errorf("SendersIn(%d, %d, except %s) = %q, want %q", c.from, c.to, c.except, s, c.want)
		}
	}
}
```

Add `"strings"` to the file's imports.

- [ ] **Step 2: Run them to verify they fail**

Run: `go test -p 1 ./internal/inbox/ ./internal/store/ -run 'ReceiptCursors|SendersIn'`
Expected: compile errors (`MoveReceipts`, `SendersIn`, `proto.ReceiptMsg` undefined).

- [ ] **Step 3: Types and Redis**

In `internal/proto/messages.go`:

```go
// ReceiptMsg (ZL-M4) is one user's progress in a conversation: every message up to
// DeliveredSeq is on one of their devices, every one up to ReadSeq has been read. Cursors, like
// READ, so a stale receipt can never undo a newer one.
type ReceiptMsg struct {
	ConvID       int64  `json:"conv_id"`
	User         string `json:"user"`
	DeliveredSeq int64  `json:"delivered_seq"`
	ReadSeq      int64  `json:"read_seq"`
}
```

`internal/inbox/receipts.go`:

```go
package inbox

import (
	"context"
	"math"
	"sort"
	"strconv"
	"strings"

	"github.com/huydang/backend/internal/proto"
	"github.com/redis/go-redis/v9"
)

// rcptKey holds one conversation's receipt cursors: field "d:<user>" (delivered) and
// "r:<user>" (read). Sharded by {conv}, unlike the rest of this package, because every reader
// of it asks about one conversation: the SYNC snapshot is a single HGETALL.
func rcptKey(conv int64) string { return "rcpt:{" + strconv.FormatInt(conv, 10) + "}" }

// cursorsScript max-merges both cursors of one user and returns {d_old, d_new, r_old, r_new}.
// Same CRDT as maxScript, but it reports the old values: the caller needs the range of seqs
// that just became delivered or read to know whom to tell.
var cursorsScript = redis.NewScript(`
local out = {}
for n = 1, 2 do
  local field, v = ARGV[2*n-1], tonumber(ARGV[2*n])
  local cur = tonumber(redis.call('HGET', KEYS[1], field) or '0')
  if v > cur then redis.call('HSET', KEYS[1], field, v) end
  out[2*n-1] = cur
  out[2*n] = math.max(v, cur)
end
return out`)

// CursorMove is what one MoveReceipts call did to a user's two cursors. A cursor that didn't
// move has From == To.
type CursorMove struct {
	DeliveredFrom, DeliveredTo int64
	ReadFrom, ReadTo           int64
}

// Moved reports whether either cursor went forward.
func (m CursorMove) Moved() bool { return m.DeliveredTo > m.DeliveredFrom || m.ReadTo > m.ReadFrom }

// Range is (lo, hi]: every seq that became delivered or read in this move. Only meaningful
// when Moved.
func (m CursorMove) Range() (lo, hi int64) {
	lo = math.MaxInt64
	if m.DeliveredTo > m.DeliveredFrom {
		lo, hi = m.DeliveredFrom, m.DeliveredTo
	}
	if m.ReadTo > m.ReadFrom {
		lo, hi = min(lo, m.ReadFrom), max(hi, m.ReadTo)
	}
	return lo, hi
}

// MoveReceipts merges user's delivered and read cursors for conv (0 = leave that cursor
// alone). Reading a message implies having it, so delivered is raised to at least read.
func (i *Inbox) MoveReceipts(ctx context.Context, user string, conv, delivered, read int64) (CursorMove, error) {
	delivered = max(delivered, read)
	r, err := cursorsScript.Run(ctx, i.rdb, []string{rcptKey(conv)},
		"d:"+user, delivered, "r:"+user, read).Int64Slice()
	if err != nil {
		return CursorMove{}, err
	}
	return CursorMove{r[0], r[1], r[2], r[3]}, nil
}

// Receipts returns every user's cursors in conv, sorted by user: the snapshot a SYNC carries
// to repair receipts a device missed while offline (decision 18).
func (i *Inbox) Receipts(ctx context.Context, conv int64) ([]proto.ReceiptMsg, error) {
	all, err := i.rdb.HGetAll(ctx, rcptKey(conv)).Result()
	if err != nil {
		return nil, err
	}
	by := map[string]*proto.ReceiptMsg{}
	for field, v := range all {
		kind, user, ok := strings.Cut(field, ":")
		if !ok {
			continue
		}
		r := by[user]
		if r == nil {
			r = &proto.ReceiptMsg{ConvID: conv, User: user}
			by[user] = r
		}
		n, _ := strconv.ParseInt(v, 10, 64)
		if kind == "d" {
			r.DeliveredSeq = n
		} else {
			r.ReadSeq = n
		}
	}
	out := make([]proto.ReceiptMsg, 0, len(by))
	for _, r := range by {
		out = append(out, *r)
	}
	sort.Slice(out, func(a, b int) bool { return out[a].User < out[b].User })
	return out, nil
}
```

- [ ] **Step 4: Postgres**

In `internal/store/store.go`:

```go
// SendersIn lists, sorted, who sent normal messages in (from, to] of conv, other than except:
// the only people a receipt for that range concerns (spec decision 16). Recall rows are left
// out; the recalled original still counts, its sender may want to know it was seen before.
// One range scan on the primary key.
func (s *Store) SendersIn(ctx context.Context, convID, from, to int64, except string) ([]string, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT DISTINCT sender_user FROM messages
		  WHERE conv_id = $1 AND seq > $2 AND seq <= $3 AND kind = 'msg' AND sender_user <> $4
		  ORDER BY sender_user`, convID, from, to, except)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}
```

- [ ] **Step 5: Run the tests**

Run: `go test -p 1 ./internal/inbox/ ./internal/store/`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add internal/proto/messages.go internal/inbox/ internal/store/
git commit -m "feat(inbox,store): receipt cursors per conversation and sender lookup"
```

---

### Task 5: Receipts end to end (DELIVERED, RECEIPT, SYNC snapshot)

**Files:**
- Modify: `internal/proto/frame.go` (frame types)
- Modify: `internal/proto/messages.go` (`SyncResultMsg.Receipts`)
- Modify: `internal/fanout/fanout.go` (`Envelope.Receipt`, `publish`, `DeliverReceipt`)
- Modify: `internal/router/router.go` (`Handler`, `cursorRequest`, `handleRead`, `handleDelivered`, `notifyReceipt`, `handleSync`)
- Modify: `internal/cs/cs.go` (`dispatch`, `deliverLoop`, `relay`)
- Modify: `internal/cs/compat.go` (`syncForV1`)
- Test: `internal/router/receipt_test.go`, `internal/cs/compat_test.go` (append)

**Interfaces:**
- Consumes: Task 4's `MoveReceipts`, `CursorMove`, `Receipts`, `SendersIn`, `proto.ReceiptMsg`; Task 3's `session.v`.
- Produces: `proto.Delivered = 14`, `proto.Receipt = 15`; `proto.DeliveredMsg` (alias of `ReadMsg`); `SyncResultMsg.Receipts []ReceiptMsg`; `fanout.Envelope.Receipt *proto.ReceiptMsg`; `(*Fanout).DeliverReceipt(ctx, proto.ReceiptMsg, users []string) error`; `POST /delivered`.

- [ ] **Step 1: Write the failing tests**

`internal/router/receipt_test.go`:

```go
package router

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/huydang/backend/internal/fanout"
	"github.com/huydang/backend/internal/proto"
	"github.com/huydang/backend/internal/sequencer"
	"github.com/huydang/backend/internal/store"
	"github.com/redis/go-redis/v9"
)

// subscribe listens on a CS node's channel and waits until the subscription is live.
func subscribe(t *testing.T, e *env, node string) *redis.PubSub {
	t.Helper()
	sub := e.rdb.Subscribe(context.Background(), fanout.Channel(node))
	t.Cleanup(func() { sub.Close() })
	if _, err := sub.Receive(context.Background()); err != nil {
		t.Fatal(err)
	}
	return sub
}

// nextReceipt returns the next RECEIPT envelope on sub, skipping message envelopes, or nil if
// none arrives within wait.
func nextReceipt(t *testing.T, sub *redis.PubSub, wait time.Duration) *proto.ReceiptMsg {
	t.Helper()
	deadline := time.After(wait)
	for {
		select {
		case m := <-sub.Channel():
			var env fanout.Envelope
			must(t, json.Unmarshal([]byte(m.Payload), &env))
			if env.Receipt != nil {
				return env.Receipt
			}
		case <-deadline:
			return nil
		}
	}
}

// TestReceiptGoesOnlyToSenders (decision 16, Review Focus #5): in group conv 2 only alice has
// sent. carol reading tells alice and not bob; bob's DELIVERED tells alice; alice reading her
// own message tells nobody, not even herself. The SYNC snapshot lists the others' cursors.
func TestReceiptGoesOnlyToSenders(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	must(t, e.reg.Register(ctx, "alice", "pc", "cs-a"))
	must(t, e.reg.Register(ctx, "bob", "pc", "cs-b"))
	toAlice, toBob := subscribe(t, e, "cs-a"), subscribe(t, e, "cs-b")
	post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 2, ClientMsgID: "a-1", Body: "hi all"}, nil)

	if code := post(t, srv.URL, "/read", "carol", "pc", proto.ReadMsg{ConvID: 2, UpToSeq: 1}, nil); code != http.StatusNoContent {
		t.Fatalf("read status %d", code)
	}
	if rc := nextReceipt(t, toAlice, 3*time.Second); rc == nil || *rc != (proto.ReceiptMsg{ConvID: 2, User: "carol", DeliveredSeq: 1, ReadSeq: 1}) {
		t.Fatalf("alice got %+v, want carol delivered 1 read 1", rc)
	}
	if rc := nextReceipt(t, toBob, 300*time.Millisecond); rc != nil {
		t.Fatalf("bob got %+v: he sent nothing, he must not be told", rc)
	}

	post(t, srv.URL, "/delivered", "bob", "pc", proto.DeliveredMsg{ConvID: 2, UpToSeq: 1}, nil)
	if rc := nextReceipt(t, toAlice, 3*time.Second); rc == nil || *rc != (proto.ReceiptMsg{ConvID: 2, User: "bob", DeliveredSeq: 1}) {
		t.Fatalf("alice got %+v, want bob delivered 1 read 0", rc)
	}

	post(t, srv.URL, "/read", "alice", "pc", proto.ReadMsg{ConvID: 2, UpToSeq: 1}, nil)
	if rc := nextReceipt(t, toAlice, 300*time.Millisecond); rc != nil {
		t.Fatalf("alice was sent her own receipt: %+v", rc)
	}

	var page proto.SyncResultMsg
	post(t, srv.URL, "/sync", "alice", "pc", proto.SyncMsg{ConvID: 2}, &page)
	want := []proto.ReceiptMsg{{ConvID: 2, User: "bob", DeliveredSeq: 1}, {ConvID: 2, User: "carol", DeliveredSeq: 1, ReadSeq: 1}}
	if len(page.Receipts) != 2 || page.Receipts[0] != want[0] || page.Receipts[1] != want[1] {
		t.Fatalf("snapshot = %+v, want %+v (alice's own cursor left out)", page.Receipts, want)
	}
}

// TestReceiptCursorClamped (Review Focus #4): a bogus DELIVERED 1e18 would mark every future
// message "delivered" forever. It is clamped to the last real seq, like READ.
func TestReceiptCursorClamped(t *testing.T) {
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "a-1", Body: "hi"}, nil)
	post(t, srv.URL, "/delivered", "bob", "pc", proto.DeliveredMsg{ConvID: 1, UpToSeq: 1e18}, nil)
	var page proto.SyncResultMsg
	post(t, srv.URL, "/sync", "alice", "phone", proto.SyncMsg{ConvID: 1}, &page)
	if len(page.Receipts) != 1 || page.Receipts[0].DeliveredSeq != 1 {
		t.Fatalf("snapshot = %+v, want bob delivered clamped to 1", page.Receipts)
	}
}

// TestSnapshotOnFinalPageOnly (decision 19): a full page means "ask again", so it carries no
// snapshot; the page that catches the client up does.
func TestSnapshotOnFinalPageOnly(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	for i := int64(1); i <= proto.SyncPageSize; i++ {
		if _, _, err := e.st.Append(ctx, store.NewMessage{ConvID: 1, Seq: i, Epoch: 1, Partition: sequencer.PartitionOf(1),
			SenderUser: "alice", SenderDevice: "phone", ClientMsgID: fmt.Sprint("p-", i), Body: "x"}); err != nil {
			t.Fatal(err)
		}
	}
	post(t, srv.URL, "/delivered", "bob", "pc", proto.DeliveredMsg{ConvID: 1, UpToSeq: proto.SyncPageSize}, nil)
	var full, last proto.SyncResultMsg
	post(t, srv.URL, "/sync", "alice", "phone", proto.SyncMsg{ConvID: 1}, &full)
	post(t, srv.URL, "/sync", "alice", "phone", proto.SyncMsg{ConvID: 1, FromSeq: proto.SyncPageSize}, &last)
	if len(full.Messages) != proto.SyncPageSize || full.Receipts != nil {
		t.Fatalf("full page: %d msgs, receipts %+v, want 200 and none", len(full.Messages), full.Receipts)
	}
	if len(last.Receipts) != 1 {
		t.Fatalf("final page receipts = %+v, want bob's", last.Receipts)
	}
}
```

Append to `internal/cs/compat_test.go`:

```go
// TestReceiptOverSocket: bob's DELIVERED becomes a RECEIPT on alice's socket. A v1 socket of
// alice's gets nothing (it couldn't parse frame 15).
func TestReceiptOverSocket(t *testing.T) {
	addr := startStack(t)
	alice := dial(t, addr, "alice", "phone")
	aliceOld := dialV(t, addr, "alice", "tablet", 1)
	bob := dial(t, addr, "bob", "pc")

	alice.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "c-1", Body: "hi"})
	alice.expect(proto.Ack, &proto.AckMsg{})
	bob.expect(proto.Deliver, &proto.Message{})
	aliceOld.expect(proto.Deliver, &proto.Message{})

	bob.write(proto.Delivered, proto.DeliveredMsg{ConvID: 1, UpToSeq: 1})
	var rc proto.ReceiptMsg
	alice.expect(proto.Receipt, &rc)
	if rc != (proto.ReceiptMsg{ConvID: 1, User: "bob", DeliveredSeq: 1}) {
		t.Fatalf("receipt = %+v", rc)
	}
	aliceOld.none(500 * time.Millisecond)
}
```

- [ ] **Step 2: Run them to verify they fail**

Run: `go test -p 1 ./internal/router/ ./internal/cs/ -run 'Receipt|Snapshot'`
Expected: compile errors (`proto.Delivered`, `proto.DeliveredMsg`, `Envelope.Receipt` undefined).

- [ ] **Step 3: Proto**

In `internal/proto/frame.go`, append to the `const` block after `Error`:

```go
	Delivered // ZL-M4, v2 only
	Receipt   // ZL-M4, v2 only
```

and append `"DELIVERED", "RECEIPT"` to `typeNames`.

In `internal/proto/messages.go`:

```go
// DeliveredMsg (ZL-M4) says "this user has every message of conv up to seq N on a device".
// Same shape and same cursor rules as READ.
type DeliveredMsg = ReadMsg
```

and add to `SyncResultMsg`:

```go
	// Receipts (ZL-M4, v2) is the other members' cursors, only on the final page of a SYNC: it
	// repairs any RECEIPT this device missed while offline.
	Receipts []ReceiptMsg `json:"receipts,omitempty"`
```

- [ ] **Step 4: Fan-out**

In `internal/fanout/fanout.go`, add to `Envelope`:

```go
	Receipt *proto.ReceiptMsg `json:"receipt,omitempty"` // ZL-M4: set instead of Msg for a RECEIPT
```

Add:

```go
// publish sends env to each CS node with that node's targets: the "one PUBLISH per node"
// half of edge ⑪, shared by messages and receipts.
func (f *Fanout) publish(ctx context.Context, byNode map[string][]Target, env Envelope) []error {
	var errs []error
	for node, targets := range byNode {
		env.Targets = targets
		payload, err := json.Marshal(env)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		errs = append(errs, f.rdb.Publish(ctx, Channel(node), payload).Err())
	}
	return errs
}

// DeliverReceipt sends rc to every device of users (ZL-M4, decision 17). Unlike Deliver there
// is no inbox bump and no outbox: a lost receipt is repaired by the next one or by the SYNC
// snapshot.
func (f *Fanout) DeliverReceipt(ctx context.Context, rc proto.ReceiptMsg, users []string) error {
	var errs []error
	byNode := map[string][]Target{}
	for _, user := range users {
		sessions, err := f.reg.Lookup(ctx, user)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		for _, s := range sessions {
			byNode[s.Node] = append(byNode[s.Node], Target{User: user, Device: s.Device})
		}
	}
	errs = append(errs, f.publish(ctx, byNode, Envelope{Receipt: &rc})...)
	return errors.Join(errs...)
}
```

In `Deliver`, replace the final `for node, targets := range byNode { ... }` loop with:

```go
	errs = append(errs, f.publish(ctx, byNode, Envelope{Msg: msg})...)
```

- [ ] **Step 5: Router**

In `Handler`, add next to `/read`:

```go
	mux.HandleFunc("POST /delivered", rt.handleDelivered)
```

Replace `handleRead` with:

```go
// cursorRequest decodes and authorizes a READ or DELIVERED body and clamps up_to_seq to the
// last real seq: the cursors only move forward, so one bogus huge value (bug or malice) would
// pin them forever. ok=false means an error was already written.
func (rt *Router) cursorRequest(w http.ResponseWriter, r *http.Request) (user string, in proto.ReadMsg, ok bool) {
	user, _, ok = identity(r)
	if !ok || json.NewDecoder(r.Body).Decode(&in) != nil || in.ConvID <= 0 || in.UpToSeq < 0 {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return "", in, false
	}
	if !rt.authorize(w, r.Context(), in.ConvID, user, "") {
		return "", in, false
	}
	last, err := rt.cfg.Store.MaxSeq(r.Context(), in.ConvID)
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
		return "", in, false
	}
	in.UpToSeq = min(in.UpToSeq, last)
	return user, in, true
}

// handleRead moves the user's read cursor (READ): the badge cursor (sharded by user) and the
// receipt cursors (sharded by conv). Both are max-merges, so no partition owner is needed.
func (rt *Router) handleRead(w http.ResponseWriter, r *http.Request) {
	user, in, ok := rt.cursorRequest(w, r)
	if !ok {
		return
	}
	if err := rt.cfg.Inbox.MarkRead(r.Context(), user, in.ConvID, in.UpToSeq); err != nil {
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
		return
	}
	rt.moveReceipts(w, r.Context(), user, in.ConvID, in.UpToSeq, in.UpToSeq)
}

// handleDelivered moves the user's delivered cursor (DELIVERED, ZL-M4).
func (rt *Router) handleDelivered(w http.ResponseWriter, r *http.Request) {
	user, in, ok := rt.cursorRequest(w, r)
	if !ok {
		return
	}
	rt.moveReceipts(w, r.Context(), user, in.ConvID, in.UpToSeq, 0)
}

// moveReceipts stores the cursors before answering (so 204 means "stored") and, if they moved,
// tells the senders of the newly covered messages after answering (decision 18).
func (rt *Router) moveReceipts(w http.ResponseWriter, ctx context.Context, user string, conv, delivered, read int64) {
	mv, err := rt.cfg.Inbox.MoveReceipts(ctx, user, conv, delivered, read)
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
		return
	}
	w.WriteHeader(http.StatusNoContent)
	if mv.Moved() {
		rt.notifyReceipt(user, conv, mv)
	}
}

// notifyReceipt publishes a RECEIPT to the senders of messages in the moved range only, never
// to every member: in a 1,000-member group that is the difference between O(n) and O(n²)
// frames per round of reads (decision 16). Best-effort, on a detached context like fan-out.
func (rt *Router) notifyReceipt(user string, conv int64, mv inbox.CursorMove) {
	rt.bg.Go(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		lo, hi := mv.Range()
		senders, err := rt.cfg.Store.SendersIn(ctx, conv, lo, hi, user)
		if err != nil || len(senders) == 0 {
			if err != nil {
				slog.Warn("receipt: sender lookup failed; the SYNC snapshot will repair it", "conv", conv, "err", err)
			}
			return
		}
		rc := proto.ReceiptMsg{ConvID: conv, User: user, DeliveredSeq: mv.DeliveredTo, ReadSeq: mv.ReadTo}
		if err := rt.cfg.Fanout.DeliverReceipt(ctx, rc, senders); err != nil {
			slog.Warn("receipt: publish incomplete; the SYNC snapshot will repair it", "conv", conv, "err", err)
		}
	})
}
```

Add `"github.com/huydang/backend/internal/inbox"` and `"slices"` to the imports if missing.

In `handleSync`, replace the final `writeJSON` with:

```go
	res := proto.SyncResultMsg{ConvID: in.ConvID, FromSeq: in.FromSeq, Messages: msgs}
	// Only the page that catches the client up carries the snapshot (decision 19). Best-effort:
	// a Redis error costs the snapshot, not the messages.
	if len(msgs) < proto.SyncPageSize {
		if rcpts, err := rt.cfg.Inbox.Receipts(r.Context(), in.ConvID); err == nil {
			res.Receipts = slices.DeleteFunc(rcpts, func(rc proto.ReceiptMsg) bool { return rc.User == user })
		}
	}
	writeJSON(w, http.StatusOK, res)
```

Note: `slices.DeleteFunc` on an empty result returns an empty non-nil slice; `omitempty` drops it from the JSON either way, and `TestSnapshotOnFinalPageOnly` checks `full.Receipts == nil` on a page where this branch doesn't run.

- [ ] **Step 6: CS**

In `internal/cs/cs.go`:

1. `dispatch`, after `case proto.Read:`:

```go
	case proto.Delivered:
		s.relay(ctx, sess, "/delivered", &proto.DeliveredMsg{}, body, 0, nil)
```

2. `deliverLoop`, at the top of the per-envelope body after unmarshalling:

```go
		if env.Receipt != nil {
			for _, t := range env.Targets {
				if sess := s.lookup(t.User, t.Device); sess != nil && sess.v >= 2 {
					sess.enqueue(proto.Receipt, env.Receipt)
				}
			}
			continue
		}
```

In `internal/cs/compat.go`, add as the first line of `syncForV1`'s body:

```go
	r.Receipts = nil
```

- [ ] **Step 7: Run the tests**

Run: the test command from Global Constraints.
Expected: PASS (whole suite: fan-out refactor touches every message path).

- [ ] **Step 8: Commit**

```bash
git add internal/proto/ internal/fanout/ internal/router/ internal/cs/
git commit -m "feat: delivery/read receipts to senders only, with SYNC snapshot (ZL-M4)"
```

---

### Task 6: zcli — recall, DELIVERED, receipts

**Files:**
- Modify: `internal/cli/cli.go` (`Client`, `Run`, `onFrame`, `accept`, `onSyncResult`, `command`, new `render`, `scheduleDelivered`, `stopDelivered`)
- Test: `internal/cli/cli_test.go` (fake CS), `internal/cli/recall_test.go`

**Interfaces:**
- Consumes: `proto.KindRecall`, `proto.Delivered`, `proto.Receipt`, `proto.DeliveredMsg`, `proto.ReceiptMsg`, `SyncResultMsg.Receipts`.
- Produces: commands `recall <conv> <seq>`; `var DeliveredEvery`; `func render(proto.Message) string`.

- [ ] **Step 1: Write the failing tests**

In `internal/cli/cli_test.go`, add `delivered chan proto.DeliveredMsg` to `fakeCS`, create it in `startFakeCS` (`delivered: make(chan proto.DeliveredMsg, 100)`), and add to the `switch` in `serve`:

```go
		case proto.Delivered:
			var m proto.DeliveredMsg
			json.Unmarshal(body, &m)
			f.delivered <- m
```

`internal/cli/recall_test.go`:

```go
package cli

import (
	"io"
	"path/filepath"
	"testing"
	"time"

	"github.com/huydang/backend/internal/proto"
)

// TestRecallCommand: `recall 1 7` queues a SEND with kind recall, ref 7, no body, numbered like
// any message of conv 1.
func TestRecallCommand(t *testing.T) {
	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	<-f.conns
	io.WriteString(stdin, "recall 1 7\n")
	m := f.nextSend(t)
	if m.Kind != proto.KindRecall || m.RefSeq != 7 || m.Body != "" || m.DevSeq != 1 {
		t.Fatalf("recall SEND = %+v", m)
	}
}

// TestNotAllowedIsDropped (decision 5): not_allowed is final. The recall leaves the outbox and
// is never resent; the message queued behind it is not held up.
func TestNotAllowedIsDropped(t *testing.T) {
	f := startFakeCS(t)
	stdin := startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns
	io.WriteString(stdin, "recall 1 7\nsend 1 after\n")
	rc, after := f.nextSend(t), f.nextSend(t)
	proto.WriteFrame(conn, proto.Error, proto.ErrorMsg{Code: proto.CodeNotAllowed, Ref: rc.ClientMsgID})
	proto.WriteFrame(conn, proto.Ack, proto.AckMsg{ClientMsgID: after.ClientMsgID, ConvID: 1, Seq: 1})
	f.noSend(t)
}

// TestDeliveredDebounced (decision 12): three DELIVERs in a burst cost one DELIVERED, carrying
// the cursor at the time it fires.
func TestDeliveredDebounced(t *testing.T) {
	old := DeliveredEvery
	DeliveredEvery = 50 * time.Millisecond
	t.Cleanup(func() { DeliveredEvery = old })
	f := startFakeCS(t)
	startClient(t, f.ln.Addr().String(), filepath.Join(t.TempDir(), "s.json"))
	conn := <-f.conns
	for seq := int64(1); seq <= 3; seq++ {
		proto.WriteFrame(conn, proto.Deliver, proto.Message{ConvID: 1, Seq: seq, Sender: "bob", Body: "x"})
	}
	select {
	case d := <-f.delivered:
		if d != (proto.DeliveredMsg{ConvID: 1, UpToSeq: 3}) {
			t.Fatalf("DELIVERED = %+v, want conv 1 up to 3", d)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no DELIVERED")
	}
	select {
	case d := <-f.delivered:
		t.Fatalf("second DELIVERED %+v: the burst should cost one", d)
	case <-time.After(200 * time.Millisecond):
	}
}

// TestRender: a recall names what it withdrew; a recalled original never shows old text.
func TestRender(t *testing.T) {
	base := proto.Message{ConvID: 1, Seq: 3, Sender: "alice", SenderDevice: "phone"}
	ev, orig, plain := base, base, base
	ev.Kind, ev.RefSeq = proto.KindRecall, 1
	orig.Recalled = true
	plain.Body = "hi"
	for m, want := range map[*proto.Message]string{
		&ev:    "[conv 1 #3] alice@phone: ↩ recalled #1",
		&orig:  "[conv 1 #3] alice@phone: (message recalled)",
		&plain: "[conv 1 #3] alice@phone: hi",
	} {
		if got := render(*m); got != want {
			t.Errorf("render = %q, want %q", got, want)
		}
	}
}
```

- [ ] **Step 2: Run them to verify they fail**

Run: `go test -p 1 ./internal/cli/ -run 'Recall|NotAllowed|Delivered|Render'`
Expected: compile errors (`DeliveredEvery`, `render` undefined).

- [ ] **Step 3: Implement**

In `internal/cli/cli.go`:

1. Add to `Client` (after `syncing`):

```go
	delivering map[int64]*time.Timer // conv → armed DELIVERED timer (one per conversation)
```

and in `Run` change the literal to `&Client{opt: opt, state: st, bursts: map[int64]burst{}, delivering: map[int64]*time.Timer{}}`; after `<-netDone` add `c.stopDelivered()`.

2. Add:

```go
// DeliveredEvery bounds DELIVERED to one frame per conversation per interval (spec decision
// 12). A variable so tests can shrink it.
var DeliveredEvery = 500 * time.Millisecond

// scheduleDelivered tells the server, once the current burst settles, how far this device has
// stored conv. The first new message arms a timer; later ones ride on it; the frame carries the
// cursor at fire time. Offline is fine: the next message after reconnecting arms it again.
func (c *Client) scheduleDelivered(conv int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.delivering[conv] != nil {
		return
	}
	c.delivering[conv] = time.AfterFunc(DeliveredEvery, func() {
		c.mu.Lock()
		delete(c.delivering, conv)
		c.mu.Unlock()
		c.write(proto.Delivered, proto.DeliveredMsg{ConvID: conv, UpToSeq: c.state.Cursor(conv)})
	})
}

// stopDelivered cancels armed timers so nothing of the client runs after Run returns.
func (c *Client) stopDelivered() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for conv, t := range c.delivering {
		t.Stop()
		delete(c.delivering, conv)
	}
}

// render prints one message line. A recall event names what it withdrew; a recalled original
// (seen in a SYNC after the fact) shows a placeholder, never its old text.
func render(m proto.Message) string {
	head := fmt.Sprintf("[conv %d #%d] %s@%s: ", m.ConvID, m.Seq, m.Sender, m.SenderDevice)
	switch {
	case m.Kind == proto.KindRecall:
		return head + fmt.Sprintf("↩ recalled #%d", m.RefSeq)
	case m.Recalled:
		return head + "(message recalled)"
	}
	return head + m.Body + describe(m.Attachment)
}
```

3. In `accept`, `case Next:` becomes:

```go
	case Next:
		if show {
			c.printf("%s", render(m))
			c.scheduleDelivered(m.ConvID)
		}
		c.state.Save()
```

4. In `onFrame`, add:

```go
	case proto.Receipt:
		var rc proto.ReceiptMsg
		json.Unmarshal(body, &rc)
		c.printf("✓✓ conv %d: %s has #%d, read #%d", rc.ConvID, rc.User, rc.DeliveredSeq, rc.ReadSeq)
```

5. In `onSyncResult`, after the `for _, m := range r.Messages` loop:

```go
	for _, rc := range r.Receipts {
		c.printf("✓✓ conv %d: %s has #%d, read #%d", rc.ConvID, rc.User, rc.DeliveredSeq, rc.ReadSeq)
	}
```

6. In `command`, add before `default:`:

```go
	case "recall":
		id, ok := conv()
		var ref int64
		if len(f) == 3 {
			ref, _ = strconv.ParseInt(f[2], 10, 64)
		}
		if !ok || ref <= 0 {
			c.printf("usage: recall <conv> <seq>")
			return
		}
		c.send(proto.SendMsg{ConvID: id, ClientMsgID: uuid.NewString(), Kind: proto.KindRecall, RefSeq: ref})
```

and add `recall <conv> <seq> | ` to the help line after `burst <conv> <n> | `.

`not_allowed` needs no new code: `onFrame`'s `Error` case already drops any refused message whose code isn't `retry`/`out_of_order`.

- [ ] **Step 4: Run the tests**

Run: `go test -p 1 -race ./internal/cli/`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add internal/cli/
git commit -m "feat(cli): recall command, debounced DELIVERED, receipt display"
```

---

### Task 7: Docs, full verification, live demo

**Files:**
- Modify: `README.md` (protocol table, demos 7–8, limits)
- Modify: `docs/superpowers/specs/2026-10-04-backend-design.md` (pointer section)

- [ ] **Step 1: Design doc pointer**

Append to `docs/superpowers/specs/2026-10-04-backend-design.md`:

```markdown
## ZL-M4: recall + receipts (added 2026-10-04)

Spec: `docs/superpowers/specs/2026-10-04-zl-m4-recall-receipts.md`. Summary: recall is a SEND
with `kind: "recall"` that blanks the original in the owner's transaction; receipts are per-user
cursors in `rcpt:{conv}`, sent as RECEIPT only to the senders of newly covered messages, with a
snapshot on the final SYNC page. Protocol v2; the CS still accepts v1 and rewrites recalls as text.
New frames: `DELIVERED = 14`, `RECEIPT = 15`.
```

- [ ] **Step 2: README**

Add `DELIVERED` and `RECEIPT` rows to the protocol table; add `recall <conv> <seq>` to the zcli commands; add two demos in the existing demo style:

- **Demo 7 — recall:** alice `send 1 oops`; bob sees it; alice `recall 1 <seq>`; bob sees `↩ recalled #<seq>`; a fresh bob device (`--device tablet`) `sync 1` shows `(message recalled)` and never the text. zcli always speaks v2, so show the v1 path with `go test -p 1 -run V1Sees -v ./internal/cs/`.
- **Demo 8 — receipts:** in conv 2, alice sends; bob's terminal receives it and alice sees `✓✓ conv 2: bob has #N, read #0` within ~0.5s; bob `read 2` → `read #N`; carol, who sent nothing, sees no receipts.

Copy the spec's "Known limits" into the README's limits section as one bullet each.

- [ ] **Step 3: Full verification**

Run: the test command from Global Constraints.
Expected: PASS, no race reports.

- [ ] **Step 4: Live demo**

Run `scripts/demo.sh`, attach alice, bob and carol (`chat cli --user <u> --device pc --cs localhost:7001`), and walk demos 7 and 8. Expected output as described in Step 2. Note anything that differs in the commit message rather than editing the README to match.

- [ ] **Step 5: Commit**

```bash
git add README.md docs/superpowers/specs/2026-10-04-backend-design.md
git commit -m "docs: ZL-M4 demos, protocol table, limits"
```
