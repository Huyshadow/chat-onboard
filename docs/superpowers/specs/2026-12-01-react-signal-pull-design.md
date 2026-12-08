# Reactions: SIGNAL + pull (diagram 1 Dec) — design

Source of truth: `Sequence-Chat Diagram for Onboard test v2 .drawio.xml`, pages **Reaction Sequence Diagram**,
**State machines**, **Client DB (ERD)**. Follow them strictly; where this doc and the diagram disagree,
the diagram wins, except for the decisions listed in §2.

## 1. Intent

Today every reaction is written into each member's pts log (`user_updates` kinds `react`, `react_read`)
and reaches devices through getDifference. That makes every tap a fan-out write per member and couples
reactions to message sync. The new design takes reactions **off the pts log**: the sender gets the
result in the ACK, everyone else gets a small `REACT_SIGNAL` and pulls current counts by
`reaction_rev` over HTTP, only for chats on screen. Reaction order does not matter, only the latest
counts per message, so one per-message version (`reaction_rev`) is enough.

Goals
- Reactions stop writing to `user_updates`; getDifference no longer carries them.
- One rule everywhere (ACK, pull, snapshot): `rev ≤ local reactionRev → skip`, else replace counts + my emojis.
- Pull only what changed (the SIGNAL dirty set); background work never blocks the active chat.

Non-goals
- No per-chat or per-device reaction queue / counter (rejected 30 Nov: too heavy on the server).
- No cross-device "reaction read" (see §2 D2).
- No change to message send/sync (the Send page only gained payload examples).
- Custom react upload page: already on main (`react-uploads.ts`, `POST /reacts/custom`); not in scope.

Anti-goals (a failure even if it works)
- A device ever shows lower counts than it has already shown (rev going backwards).
- A tap lost or counted twice across retry / reconnect / restart.
- Double animation of the same change (a device that jumps rev 5 → 7 never plays 6).

## 2. Decisions taken in conversation (1 Dec)

- **D1 One REACT batch per chat, no item cap.** Each 500 ms flush sends all merged ops of the chat; 1 batch
  in flight per chat. `ReactBatchMax = 12` goes (server + client). The pseudo-code line
  "inFlight = first 12 of kept" in the diagram is stale. Spam is bounded by the 500 ms flush, the merge, and
  the server RATE_LIMITED bucket. "over cap" in the give-up rule is about pending age/size, not batch size.
- **D2 Reaction read is dropped.** `REACT_READ` frame, `react_read` update kind, `READ_ACK.react`,
  client `reaction_seen_rev` / `reaction_other_rev` go. The badge clears only on the device where the chat
  is opened (receiver R1 "badge").
- **D3 Approach A:** stacked draft PRs from origin/main, one per flow (§6).

## 3. Protocol (diagram payloads, verbatim names)

**REACT** (C→S, 1 batch per chat, flush 500 ms):
`{conv, ops:[{client_react_id, msg, op: add|clear, emoji?, effect?}]}` — `clear`+emoji = that emoji only,
`clear` without emoji = clear all of mine on the message. Resend = byte-for-byte the same body.

**ACK** (S→C, 1 per batch, 1 result per msg):
`{conv, ids, status:"OK", msgs:[{msg, rev, counts, mine}]}` or
`{conv, ids, status:"RATE_LIMITED", retry_after_ms}`. Empty clear → same rev, no SIGNAL.
Dedupe runs before the rate limit, so a resend of an applied batch gets its first ACK.

**REACT_SIGNAL** (S→C push, no counts): `{type, conv, msgs:[{msg, rev, by, effect?}]}`.
Sent on every commit for DMs / small chats; groups > 20 members (tbd): first at once, then ≤ 1 per 500 ms
covering everything since the last one.

*Observability fields:* `server_ts` on an OK ACK and `commit_ms` on each SIGNAL item are the core's clock
(Unix ms) after the commit: additive optional fields, no version bump (protocol stays v10, golden frames
unchanged). A merged SIGNAL item keeps the newest rev's `commit_ms`.

**GET reacts** (HTTP; one response shape for every call):
`{status, synced_at, chats:[{conv, msgs:[{msg, rev, counts, mine, who?}], latest_on_mine?} | {conv, status:"LOG_EXPIRED"}]}`.
Request variants: dirty ids `{conv, msgs:[{msg, rev}]}`; ① priority `{queue:"priority", chats:[{conv, active?, msgs}]}`;
② background / §6 delta `{queue:"background"|"scheduled", chats:[{conv, since, msgs}]}`;
§6 snapshot `{queue:"scheduled", mode:"snapshot", chats:[{conv, max:200}]}`.
Only msgs with `rev > known` come back; `who` (full list, user + emoji + reacted_at) only on my msgs.
Delta with `since` also returns msgs changed since that are not in `msgs` (from the 7-day log).

*My call:* the route is `POST /reacts/pull` (a body is needed and `GET /reacts` is already the catalogue).

## 4. Server

- Apply (any core, unchanged ownership): ① dedupe by `client_react_id` (react_ops PK) ② rate limit (whole
  batch, before any tx) ③ 1 tx per message: `FOR UPDATE`, ops in order; real change → `reaction_revision + 1`,
  log row, SIGNAL after commit; empty clear → same rev, no reaction row, no SIGNAL, but the op is recorded in react_ops (rev 0) so a resend replays.
- Ops: `add` = +1 of an emoji (can repeat); `clear emoji` = remove all my reactions of that emoji;
  `clear` = all mine. `nothing_to_clear` becomes "empty clear, OK, same rev" (the diagram drops it as an error).
- Stop writing `react` / `react_read` rows to `user_updates`; remove those kinds from getDifference.
- React log = `react_ops` (already has user, emoji, op, rev, created_at = reacted_at). Retention 7 d.
- `latest_on_mine` per chat in the pull response (newest reacted_at on my messages).
- Spam taps: 500 ms batch + rate limit · receivers get ≤ 1 SIGNAL per 1–2 s (diagram target).

**DB change request (needs user approval before PR 1 merges — no-direct-DB-changes rule):**
1. `react_ops` retention: delete rows older than 7 d (job or on-write prune) + index `(conv_id, created_at)`
   exists already. Dedupe beyond 7 d is not needed (client gives up after 1 day).
2. `user_updates.kind`: drop `react`, `react_read` from the CHECK.
3. Index for `latest_on_mine` if the query needs one (proposal in PR 1).
4. `react_ops.effect`: stop writing it, drop the column (D4: effect is not stored).

## 5. Client

**DB (ERD)**: `messages.reaction_rev`, `reactionPlayedRev`, `react_stale`; `message_reacts.reacted_at`;
`conv_state.last_react_sync_at` (+ index, server `synced_at`, set in the same tx as apply).
Removed: `reaction_seen_rev`, `reaction_other_rev`, `conv_state.react_unread` (D2), `reacts_base_rev` if unused.
`localStorage pending_reacts {client_react_id, conv, M.server_id, op, emoji?}`, tap order, removed on ACK;
Page only (the worker can't reach localStorage). Overlay for pending ops in memory only.

**Sender (A0–A10)**: tap → overlay + pending (A1); no server_id → wait (A2); merge before flush (A3:
+❤️…clear ❤️ → drop the +; …clear all → drop all earlier unsent; clear with nothing to remove → drop,
where mine = local DB + ACKed + in flight; clear then + → send both, in order) → dropped (A4) or
queued (A5) → sending (A6) → no ACK in 5 s or RATE_LIMITED → retry the same batch, same ids, never
re-merge, wait 1, 2, 4 … ≤ 30 s ± jitter or `retry_after` (A7) → ACK: rev > local → replace counts,
remove from pending (A8) → overlay cleared (A9). Late ACK after a newer pull → rev ≤ local → skip.
Pull already at rev ≥ my op (ACK lost) → A8. Socket drop → A10: pull first, then resend.
Give up > 1 day or over cap → drop from pending, clear overlay.

> **Amended 7 Dec 2026 (react log, protocol v11):** the ACK carries a log seq, not counts. An ACKed op
> is NOT removed from `pending_reacts`: it is saved with `ackSeq` and never resent, and its +1 is drawn
> until the page reads the message at rev ≥ `ackSeq`, also after a restart. There is no 5 s hold: a pull
> that fails leaves the tap drawn (the screen never rolls back); only the 1-day give-up drops it.

Send queue per chat (diagram pseudo-code; batch cap removed by D1):
```
flush()  every 500 ms
  if inFlight: return              // 1 batch in flight
  drop expired (> 1 day, over cap) → clear overlay
  kept, dropped = merge(pending)
  pending -= dropped
  inFlight = kept (by seq)         // D1: no "first 12"
  send()
send()        REACT { conv, ops } (same ids every time); no ACK in 5 s → retry()
retry(wait?)  wait = wait ?? 1, 2, 4 … ≤ 30 s ± jitter; RATE_LIMITED → server's retry_after; send()
onAck(ids, rev)
  ids ≠ inFlight → ignore          // late / duplicate
  pending -= ops
  acked += (op, rev)               // overlay until reaction_rev ≥ rev
  inFlight = null → flush()
onDisconnect  keep inFlight + pending, stop timers
onReconnect   pull → send(inFlight) → flush()
onAppStart    load pending → pull → resend → flush()
```

**Receiver (R0–R6)**: SIGNAL for a chat on screen → add ids to the chat's dirty set (no GET yet); first
SIGNAL starts a 300 ms timer → ONE pull for all dirty ids, clear set; 1 pull in flight per chat, SIGNALs
during it → one more after. Chat not open / in background → `react_stale`, my msg → save who + reacted_at,
badge, no pull. Apply: rev ≤ local skip (R3), else replace counts, reactionRev = rev (R4); emojis added and
rev > `reactionPlayedRev` → animate, then played = rev (R5); clear, or already played → no animation (R6).

**Input (I0–I7)**: I1 hover message (desktop only) → show reaction bar; I2 pointer on an emoji in the bar
→ play hover preview once; I3 pointer on a chip → show who reacted (99+ cap). Hover never sends.
I4 mouse down on emoji or chip → 400 ms timer; release < 400 ms = I5 tap
(small anim, +1 → sender A0 "tap add"); held ≥ 400 ms = I6 long press (big anim, +1); move off / scroll /
Esc = I7 cancelled, nothing sent. Tap on an existing chip = +1 (multi-react). No mobile client: the
diagram's mobile rules (finger down, who-reacted list on open) are out of scope.

**Range pull triggers** (diagram "Range pull triggers" + R2 "GET reacts (visible range)"):
- SIGNAL for a chat on screen → all dirty msg ids (not just the visible range).
- Reconnect / app start → visible range of open chats + known revs, before resending.
- Open chat / scroll → new visible range, stale msgs included.
- Background → no pull, mark `react_stale`.

**Queues**: ① priority (active chat first, then open chats; visible range + known revs) runs first and
blocks resend; ② background (other chats + known revs + `since` = last_react_sync_at, ≤ 20 chats per
call, throttled) runs after resend and pauses while priority has work; a chat that gets opened jumps
to priority. App start: load pending → priority pull → resend → flush. ACK lost + socket dropped →
reconnect pull gets the new rev, overlay clears; the resend is deduped.

**§6 scheduled sync**: 30 s after app start (after priority + resend), then every 10 min while open, on
the background queue. Target: each chat synced every 24 h, hard limit 2 d (log = 7 d). Pick chats with
`last_react_sync_at` > 24 h (null first), oldest first, 20 per call, ≤ 3 calls per run. Last sync ≤ 7 d →
delta with `since` (= last synced_at, no age limit on msgs; server returns every msg changed since, also
ones not in `msgs`). Else / null / `LOG_EXPIRED` → snapshot of newest 200 (≤ 2 chats per call, no rev
filter, response holds only msgs WITH reactions, replaces who list). On `LOG_EXPIRED` the client keeps that
chat's `last_react_sync_at` and snapshots it. Skip when app in background, low power, metered, or priority
busy. Client apply = 1 tx: apply if rev > local + `last_react_sync_at = synced_at`.
No backfill: older msgs keep their last known reactions; scroll / open → range pull by known rev fixes
them (rev lives on the msg row, so this never needs the log).

**Chat list**: newer of last message ts or newest `reacted_at` on my msgs; reactions don't move the chat up.

## 6. PR stack (approach A)

1. `react-pull/1-server` — ACK with counts/mine/rev, REACT_SIGNAL (+ group throttle), `POST /reacts/pull`
   (all variants, LOG_EXPIRED), no batch cap, reactions off `user_updates`, REACT_READ removed. DB checkpoint.
2. `2-sender` — merge rules, A0–A10, ACK apply, retry/backoff, pending_reacts shape.
3. `3-receiver` — dirty set + debounced pull, open chat / scroll visible-range pull, R0–R6, react_stale,
   reactionPlayedRev, reacted_at.
4. `4-reconnect` — priority (visible range of open chats) / background queues, app start order.
5. `5-scheduled` — §6 schedule, delta / snapshot, last_react_sync_at, react log retention job.
6. `6-ui` — input machine I0–I7, chat list latest_on_mine, remove reaction-read UI.

Between 1 and 3 other devices do not see reactions live (drafts only). Each PR: TDD, then the
existing reaction e2e on a clean build (`rm -rf .vite out .run`; reaction/* failures are baseline).

Diagram test case "2 devices, same user (M at rev 5)": both lock M's row, one after the other, last one
wins. add then clear → 6, 7 → none of mine; clear then add → 6, 7 → one ❤️; a device that jumps to 7
never plays 6.

## 7. Calls made after the builder check (diagram silent; my calls, check them)

- **C1 Rejections.** ACK `msgs[]` item gains `status: "REJECTED", code` for ops that cannot apply:
  `forbidden`, `unknown_message` (incl. recalled), `unknown_react`, `id_reused`, `limit` (per-react cap stays).
  Client: drop those ops from pending, clear overlay, no retry. `nothing_to_clear` is no longer an error (§4).
- **C2 Protocol v10**, no dual path (approach C was rejected): old clients are not supported.
- **C3 SIGNAL throttle** lives on the connection server, per (conv, socket): it already holds the receiver's
  socket, so no cross-core state. First SIGNAL at once, then ≤ 1 per 500 ms merging msg ids (newest rev per msg).
- **C4 reacted_at** = `message_reactions.updated_at`. Delta "changed since" = `react_ops.created_at > since`;
  `since` older than 7 d → `LOG_EXPIRED`. Pruning react_ops at 7 d is safe for dedupe: the client gives up after 1 day.
- **C5 Old data.** The DB change request deletes `react` / `react_read` rows from `user_updates`; client
  migration drops `reaction_seen_rev`, `reaction_other_rev`, `conv_state.react_unread`, and sets
  `last_react_sync_at = NULL` so the first scheduled sync snapshots.
- **C6 Recalled messages** are omitted from pulls (recall reaches the client through message sync).
- **D4 (user, 1 Dec, diagram "test v2") Long press stays big on live devices.** REACT op keeps optional
  `effect: "big"` (long press; omitted = click). The server does **not store** it and it is **not pulled**: it is
  only copied into the REACT_SIGNAL item `{msg, rev, by, effect?}`. A merged SIGNAL (big groups) keeps the last
  effect per msg. The receiver keeps the SIGNAL's effect with the dirty id and plays big after the pull applies
  that rev; offline / pulled devices play normal. `react_ops.effect` is no longer written (dropping the
  column joins the DB change request in §4).
- **C7 Diagram copy** committed next to this doc: `2026-12-01-react-signal-pull-diagram.drawio.xml`.

## 8. Left to the builder

Exact backoff jitter, group-size threshold constant (20, tbd), pending "over cap" size, SQLite/IndexedDB
migration numbering, how `latest_on_mine` is queried.
