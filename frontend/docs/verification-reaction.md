# Reaction KR1 harness

This harness measures the five KR1 lines for message reactions against the web client
and against a reference simulation. Design: [spec](superpowers/specs/2026-11-05-reaction-kr1-harness-design.md).
The web client does not yet expose the test seam, so the Playwright half reports
`missing` until the web refactor adds it.

## Running it

| Command | What it runs |
| --- | --- |
| `pnpm test:reaction` | Unit tests in `tests/unit/reaction` and the stress/mutant tests in `tests/stress/reaction`. No browser. |
| `pnpm e2e:reaction` | `pnpm web:build`, then the Playwright specs in `tests/e2e/reaction` against the built web client. Set `REACTION_TARGET_URL` to test an already running app instead. |
| `pnpm kr1` | Clears `.run/kr1`, runs both of the above (the second still runs if the first fails), prints the KR1 table and writes `.run/kr1-report.json` and `.run/kr1-report.md`. Exits non-zero unless every row is `pass` or `deferred`. |

Each check writes a small JSON file to `.run/kr1/` (`KR1_DIR` overrides the directory).
The report reads those files and compares them with the list in
`tests/helpers/reaction/kr1-checks.json`.

## Reading the table

| Status | Meaning |
| --- | --- |
| `pass` | Every expected check ran and met its threshold. |
| `fail` | At least one check ran and missed its threshold. The details column gives the measured value and the limit. |
| `deferred` | Every check ran, but at least one is deliberately postponed. Counts as success. |
| `missing` | At least one expected check never ran, for example the app has no harness seam or the spec crashed first. It is not a measurement, and it fails the run. The details column lists the absent checks. |

`fail` outranks `missing`, and `missing` outranks `deferred`.

The `dal` row stays `missing` until piece 2 (the IndexedDB adapter and its conformance
suite) exists. `sync` and `o2o` also stay `missing` until the client is plugged in, even though
their simulation checks (`sim-convergence`, `sim-catchup`) already pass.

## Plugging the web client in

The seam has two parts, both typed in `tests/helpers/reaction/contract.ts`.

**In.** Before the app loads, the specs set `window.__REACTION_E2E__` with `serverUrl`
(WebSocket URL of the bridge), `assetBaseUrl` (frames are `<assetBaseUrl><frameId>.svg`),
`userId`, `deviceId` and `conversations`. When it is present the app must talk to that server as that
user and device.

`conversations` lists the conversation ids the app syncs, and exactly those. The wire protocol has no frame
that tells a client which conversations exist, so a client that connects after seeding and goes offline
straight away (the DAL spec's device B) could never learn them from the server. `ready()` resolves only after
the app has caught up on all of them, and `stats().eventCursor` is the minimum cursor over them.

**Out.** The app must expose `window.__reactionHarness` with these methods:

| Method | Behavior |
| --- | --- |
| `ready()` | Resolves once the socket is connected and the app has caught up on every conversation in `conversations` (cursor at the server high-water mark). |
| `select(convId, messageSeq, frameId)` | The user picks a frame for a message. |
| `remove(convId, messageSeq)` | The user removes the frame. |
| `frameOf(convId, messageSeq)` | Current `{ frameId, revision, status }` (`pending`, `confirmed` or `failed`), or `null`. |
| `onFrameChange(listener)` | Calls back on every change; returns an unsubscribe function. |
| `setOnline(online)` | Takes the app's own connection down or up. |
| `reload()` | An in-app reload: drop all in-memory state and rebuild it from browser storage. Do not navigate. A real navigation cannot load while the browser context is offline. |
| `quiesce()` | Resolves when nothing is in flight and the outbox is empty. |
| `stats()` | `{ wireFrames, playCalls, outboxSize, eventCursor }`. `eventCursor` is the minimum over the synced conversations, so a spec that compares it with one conversation's high water gives the device only that conversation. |

`playCalls` counts animation plays started for frames this device did not just select locally:
received live, caught up after being offline, or loaded from history. It must stay 0. A play for the
user's own click is not counted.

Frame operations are counted at the server, not in the page, so a socket owned by a Worker is fine.

## Wire protocol

Messages are JSON over one WebSocket, opened at `serverUrl?user=<userId>&device=<deviceId>`.
Sequence numbers and ids are decimal strings.

| Direction | Frame | Notes |
| --- | --- | --- |
| client to server | `FRAME_SELECT` | `op_id`, `conversation_id`, `message_seq`, `frame_asset_id`, `base_revision`. |
| client to server | `FRAME_REMOVE` | Same without `frame_asset_id`. |
| client to server | `FETCH_EVENTS` | `req_id`, `conversation_id`, `after`, `through`, `limit`. Answered by `FETCH_EVENTS_OK` (`events`, `high_water`). |
| client to server | `FETCH_MESSAGE` | `req_id`, `conversation_id`, `message_seq`. Answered by `FETCH_MESSAGE_OK` (`frame_asset_id`, `frame_revision`). |
| server to client | `ACK` | `op_id`, `outcome` (`APPLIED` or `NOOP`), `event_seq`, `frame_asset_id`, `frame_revision`. |
| server to client | `REJECT` | `op_id`, `code` (`CONFLICT`, `ID_REUSE`, `FORBIDDEN`, `UNKNOWN_MESSAGE`, `UNKNOWN_FRAME`), optionally `current`. |
| server to client | `EVENT` | `kind` (`message_created`, `frame_selected`, `frame_removed`), `event_seq`, `message_seq`, actor ids, `op_id`, `frame_asset_id`, `frame_revision`, `is_noop`. Events carry the message's new revision. |
| server to client | `FETCH_FAILED` | `req_id`; the client retries. |

`MESSAGE_SEND` is not modeled: messages are seeded and arrive as `message_created` events.
Ordering never uses timestamps.

## Spam throttle

The spam check taps 20 times a second for 10 seconds and allows at most 2 frame operations in any
rolling second, with the last tap winning. The client must therefore coalesce taps per message and
send at most one frame operation per message every 600 ms.

## Where these numbers came from

The numbers recorded with this change come from a Linux cloud container (Node 22.23, headless
Chromium), not from the Mac. Frame rates and long tasks depend on the machine, so run `pnpm kr1`
on the Mac (Node 24) before treating the animation and spam rows as the KR1 result.
