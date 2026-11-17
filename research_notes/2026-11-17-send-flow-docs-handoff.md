# Send flow docs (client id, outbox, dev_seq): handoff (17 Nov 2026)

Code reading only, nothing run. Read against `main` at `31a32ba` (after #196, #198). No code changed.

## Git

| What | Where | State |
|---|---|---|
| R1 update in `research_notes/2026-11-16-send-storage-race-cases.md` | branch `docs/r1-client-id-restart`, commit `ba15007` | pushed, draft PR #199 into `main` |
| `research_notes/2026-11-17-send-flow-client-id-outbox-dev-seq.md` (repo copy of the new Notion page) | same branch, checkout is on it | **untracked, not committed** |
| This handoff | same branch | **untracked, not committed** |

Ask Huy before committing the two files to #199. Never commit to `main`.

## Notion (v2 hub `417c53c1d44c81118bb3df6bfa1dda21`)

Use `plugin:engineering:notion` (claude.ai Notion was not loaded; the plugin needed `/mcp` reconnect this session).

- **New page:** "Our chat client: how one message is sent — client id, outbox, dev_seq (checked 17 Nov 2026)", `41bc53c1d44c815ea5d1cbbe7c6f9196`. Short version, the 4 ids, sequence diagram (UI draws first, then engine; `par` = save ∥ SEND), sections on `clientMsgId`, outbox as the queue, save+send overlap vs Zalo, `dev_seq`/`inc`, failure table, opinion box, unknowns.
- **Race-cases page** `41ac53c1d44c816983e8fde19a69a5ec`: R1 got a "17 Nov update: still open" block + 4 fix options; the "Open: how Zalo makes its client id" box and "Not known yet" got 17 Nov notes.
- **Visual pack** `41ac53c1d44c81f189a8d7869c5f85f4`: M1 Normal send diagram fixed. Chat UI column added; UI draws the bubble before the engine; `par` holds only save ∥ SEND; answer with `client_msg_id`, then "changed" replaces the bubble.
- **Hub** reorganized into 4 sections (all 18 child pages kept, none moved between parents): 1 Our design (proposal), 2 Our chat client today, 3 Zalo overview, 4 Zalo checked against the code. Empty headings removed.

## What the code does (short)

- UI draws the pending bubble first (`Composer.tsx:42` → `conversation.ts:167`), `ts = Date.now()`, no `clientMsgId`.
- Worker, one tick: `clientMsgId = max(now + offset, last + 1)` → `outbox.set` → `persistState()` (snapshot now, write queued, not awaited) → `pump()` gives `dev_seq`/`inc` → SEND. Then `await` the save.
- Outbox = the queue; only ACK or Discard removes an entry. Disconnect clears only `inFlight`; `pumpAll()` resends after catch-up.
- `dev_seq` per conversation from 1 under a random `inc`; server commits only `last + 1` (`messages.go:113-130`, index `messages_dev_seq_u`). Counters are memory only, so a restart renumbers.
- No send timeout: a message that keeps failing stays pending forever (Zalo: failed after 30 s).

## Corrections made this session (don't repeat them)

- Zalo's `cliMsgId` is **not** shown to be a clock value: `const e=getTimeNow(); … sendDttm:e, … cliMsgId:t.clientId` has two separate values. What is backed: Zalo gets the server time at login, before any send.
- The bubble is drawn by the UI, not after the engine's `changed()`. `changed` is posted after the flush and means "re-read".
- The local bubble's time is `Date.now()`; `Number(clientMsgId)` is the outbox entry's `ts`.

## Open (in this order)

1. Ask Huy: add the two untracked notes to PR #199?
2. R1 fix choice (smallest first): server time in `HELLO_OK` + `clock.observe()`; persist `offset` with `ids.last`; reserve-ahead (hi/lo); restore from stored messages (needs R2). Server change touches the protocol: follow `backend/CLAUDE.md` (DeskFlow compat, spec update).
3. S1 (endless `out_of_order` after a session reopen) is still the top send bug on the race-cases page's fix order.
4. Zalo-style send timeout (mark failed, keep the row) — proposed only.
5. Where Zalo's `cliMsgId` comes from: needs a fresh extract of the Zalo PC JS (the 13 Nov scratchpad copy is gone).
