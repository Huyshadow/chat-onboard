# Reactions as an append-only log — design (3 Dec 2026)

Base: PR #249 (`react-obs/7-okr-ledger`, 2965d3c7). Branch `react-log/0-base` → one draft PR.
Notion: "Reactions as an append-only log: proposal and trade-offs (3 Dec 2026)" (42bc53c1d44c8136b24dcc0c9801b623).

## Why

Cut the server cost of a reaction tap and remove the hot row. Today every tap takes
`SELECT … FOR UPDATE` on the message row, rewrites `message_reactions`, and bumps
`messages.reaction_revision`, so crowd taps on one message wait in line on one row lock. The log
design makes a tap one insert with no lock; the client adds up the counts.

Success = the same crowd run on one message is measurably cheaper and lock-free on the new branch,
**and KR1–KR5 still pass live (hard gate: the PR is not marked done with any KR failing or slower
than its target; KR3 tap→paint p95 must stay < 1000 ms, ledger 0/0/0/0).**

## Goals

- REACT write path: dedupe → rate limit → member + emoji check → one `INSERT` into `react_ops`. No
  row lock on `messages`, no `message_reactions` write.
- Pull returns log rows, losslessly, with no fixed delay.
- Client computes counts from log rows and stays correct across devices, retries and reconnects.
- Delivered as **one** draft PR on #249, with ordered commits.
- Before/after numbers for the hot-message crowd run plus a live KR1–KR5 run.

## Non-goals

- Device-to-device sync or a backup restore for `RESYNC_REQUIRED` (marked stale instead).
- Changing taps, overlay, merge, batching (500 ms flush), retry, dedupe, SIGNAL throttling.
- Messages, pts, getDifference for messages, the outbox.

## Anti-goals (a failure even if it "works")

- A tap that committed is never pulled (lost row).
- Counts drift between devices of the same user or between users.
- Server cost per tap is not lower than #249 in the crowd run.
- Weakened test assertions.

## Approaches

1. **Log only, rewritten in place, one PR (picked).** Insert-only writes, `/reacts/log`, client
   math, old counts removed and dropped in migration 004.
2. Log + background total (worker folds the log into `message_reactions`): keeps cold start, but
   the user chose to remove the server totals and their cost.
3. Keep #249 (total + lock): no work, keeps the hot row the user wants gone.

Stacked PRs were rejected: the user asked for one PR.

## Design

### Postgres — migration `004_react_log.sql` (guarded, idempotent like 001–003)

- `react_ops.id bigserial` (the per-chat `seq`; global sequence, ordered within a chat) and
  `react_ops.txid xid8 NOT NULL DEFAULT pg_current_xact_id()`.
- Index `react_ops (conv_id, id)`.
- Clear rows keep their amount in the existing `react_ops.count`.
- After all readers are gone: drop `messages.reaction_revision` (+ its CHECK), table
  `message_reactions` (+ `message_reactions_by_user_time`). `UNIQUE (conv_id, server_id, rev)` and
  `rev` on `react_ops` go too (rev was per-message under the lock).
- Retention: rows older than 7 days are pruned (existing prune path, re-pointed at `react_ops`).

### Server

- REACT (`Frames.ApplyMessage` / `reaction.Service.ApplyBatch`): per op in one short tx — dedupe on
  `(user_id, device_id, client_react_id)` → member + emoji check → insert. Rate limit stays in the CS
  (device bucket + `rl:react:acct:{user}`, `over_budget_ms` forwarding unchanged).
- Clear amount: computed by the server in the same tx = this user's `add` rows on this message +
  emoji since their last `clear` of it. The client's amount is a hint; a mismatch logs
  `react.clear_mismatch`. Amount 0 = no-op row is still written (keeps dedupe and the ACK).
- ACK `REACT_ACK_BATCH`: `{ids, per op: seq}` (or rejected code). No counts, no mine, no rev.
- SIGNAL: `{conv, msg ids, seq, by}` (seq replaces rev); throttling unchanged.
- `GET /reacts/log?conv=&since=&limit=`: rows `id > since AND txid < pg_snapshot_xmin(pg_current_snapshot())`
  ordered by id, page limit. Response `{rows:[{seq, server_id, user, key, op, amount}], last_seq, more}`.
  If `since < log_start_seq - 1` (pruned): `RESYNC_REQUIRED {since, log_start_seq, last_seq}`.
- Removed: snapshot endpoint, `/reacts/pull`, counts in history and getDifference message payloads,
  `latest_on_mine` from `message_reactions` (re-read from `react_ops` if still shown), recall's
  reaction clearing (a recalled message's rows simply stop mattering; client hides them).

### Protocol

- REACT clear carries `amount` (hint). Version bump to v11; removed fields keep their names unused.

### Client

- Apply a pulled row: `seq ≤ message.reaction_rev` → skip; add → +1 on (msg, key, user);
  clear → −amount; then `reaction_rev = seq`, `conv_state.react_last_seq = max(…, seq)`.
- Compute msg' once, then redraw ∥ DB write. A failed DB write is replayed from the same rows.
- Only pulled rows move `reaction_rev` / `react_last_seq`. The ACK only resolves my overlay ops.
- Sender clear hint: `sentMine` (ACKed + in flight) — informational only.
- Receiver: dirty set + throttled pull unchanged; endpoint and response shape change.
- Closed chat (4 Dec, #262): a SIGNAL marks its messages `react_stale` and queues ONE background catch-up of the
  chat's log (deduped per chat, no animation). The chat list's line "X reacted to your message" comes from the stored
  rows (newest reaction by someone else on my messages, shown while newer than the last message). There is no reaction
  badge and no `react_stale = 2`; reactions pulled while the chat is closed do not play when it is opened.
- `RESYNC_REQUIRED`: set `react_stale` on the chat (older messages show no counts until pulled),
  set `react_last_seq = log_start_seq - 1`, pull from there.
- Client DB: new `conv_state.react_last_seq`; `reaction_rev` = last applied seq; `react_stale` = a
  hole older than the log; `message_reacts.count` computed locally. No key changes.

### Logs

New: `react.logged`, `react_log.retention`, `react.signal_coalesced`, `react.resync_required`,
`react.clear_mismatch`, `react.restore`, `react.pull_held_by_xmin`. Changed fields on `acked`,
`signal_recv`, `pull_start`, `pull_end`, the pull line and counters, `apply.batch`, the batch line.
Update the Notion "Reaction Log Catalog" afterwards.

## Measurement (the point of the change)

Same stack, same seed, run on #249 then on the new branch:

1. Hot message: `CONV=3 SERVER_ID=1 MEMBERS=49 TAPS=20 node scripts/react-crowd.mjs` (980 taps, one
   message). Record: tap→ACK p50/p95/max, core `react.applied` tx time p50/p95/max, total DB time per
   tap (`pg_stat_statements` reset before the run), lock waits (`log_lock_waits` + sampled
   `pg_locks` with `granted = false`), core CPU seconds for the run.
2. `pnpm test:okr` (KR1–KR5) + ledger line; compare KR3 tap→paint p95 with today's run.
3. Correctness: after the crowd, every device's counts equal `SELECT` over `react_ops`.

Report as a before/after table in the PR and on the Notion page.

## Calls made after the code check (author's calls, not user decisions)

1. **Clear-all** (`react_key` empty = everything of mine on the message, `frames_apply.go:353`):
   the server writes one clear row per emoji I have on it, each with its amount, all in the same tx.
2. **Same-user race on clear:** an add from my laptop and a clear from my phone can run at once;
   without ordering, the clear's amount misses the add and that +1 sticks forever. The tx takes
   `pg_advisory_xact_lock(hash(user_id, conv_id, server_id))` before computing the amount. It is
   per user per message, so crowd taps from different users never wait on each other (the hot row
   stays gone). Index `react_ops (conv_id, server_id, user_id, id)` for the "adds since last clear" read.
3. **"You" count** (`mine_counts`, 2edaf152): computed on the client from rows where `user = me`.
4. **Overlay:** an op leaves the overlay when `react_last_seq ≥` its ACK seq (its row has been pulled
   and applied), replacing "until `reaction_rev ≥` ACK rev".
5. **Big pulls:** a crowd makes pulls return many rows. Page by row count (limit 500) and keep
   `more`. The web media bridge `MAX_JSON_REPLY` 4096 limit (known open finding) would 503 these, so
   it is raised in this PR — otherwise KR runs on web fail.
6. **First open of a chat** (`react_last_seq = 0`): pulls from the start of the kept log, paged.

## Left to the builder

- Exact file split, test names, the prune job location.
- Whether `react.pull_held_by_xmin` is a log or a counter.
- How a stale message looks (there is no badge since #262).
