# ZL-M7 "handbook": apply the CS-fundamentals handbook to the repo

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../../architecture.md) for the current map.

**Date:** 2026-10-23 · **Branch:** `zl-m7-handbook` · **Learning docs:** `SRC/learning/chat/HANDBOOK-CHECKLIST.md`
(chapter-by-chapter checklist, backlog A1–A20), `SRC/learning/chat/E2EE.md` (E2EE design).

**Scope.** Six agents audited the repo against the 27 chapters of *Axon Senior CS Fundamentals Interview Handbook v2*
(one per chapter group, every reference read in code). Their gaps became backlog items A1–A20. This milestone builds
the small items, the security chapter (authentication, audit), and end-to-end encryption, the user's priority. The
large infra items (A11–A19: hash ring, skew drill, histograms, retry budget, saga, etcd lease, containers, read
replica, tracing) stay in the backlog with their designs in the checklist.

## Work packages

| Id | Handbook | What | Pinned by |
|---|---|---|---|
| A1 | ch05 durability | `cli.State.Save`: fsync temp → rename → fsync dir; a failed fsync keeps the old file; mode 0600 | `TestSaveFsyncsBeforeAndAfterRename`, `TestSaveKeepsOldFileWhenFsyncFails` |
| A2 | ch02/13/14 shutdown | `drainAfter`: SIGTERM fails `/readyz` ("draining"), serves `--drain-delay` (1s), then the documented shutdown order; core and CS; `demo.sh` waits for exit | `TestDrainAfter`, `TestCoreFailsReadinessBeforeShutdown`, `TestCoreDrainKeepsLeases` |
| A3 | ch12 stampede | singleflight in `members.Members`, key = conv@gen; `members_loads` gauge | `TestColdMissLoadsOnce`, `TestLoadAfterInvalidationIsNotShared` |
| A4 | ch13 Little's Law | `--pg-max-conns` (`store.WithPoolMax`), `pg_pool` gauge from `pgxpool.Stat` | `TestPoolExhaustionIsVisible`, `TestWithPoolMax` |
| A5 | ch01/04 memory | `runtime` var: goroutines, GOMAXPROCS, GOMEMLIMIT, heap, GC count, last pause | `TestRuntimeGauge` |
| A6 | ch08 isolation, indexes | tests only: READ COMMITTED assumed by `Append`; write skew under RC vs 40001 under SERIALIZABLE; EXPLAIN-pinned plans | `TestStoreRunsAtReadCommitted`, `TestWriteSkewNeedsAConstraintOrSerializable`, `TestHotQueriesUseTheirIndex` |
| A7 | ch03/06 TCP stream | tests only: frame split byte by byte, two frames in one read, peer closes mid-frame | `TestFrameSplitAcrossReads`, `TestTwoFramesInOneRead`, `TestPeerClosesMidFrame` |
| A8 | ch05.3/16/drill 4 audit | `audit_log`: hash chain, advisory-lock single writer, append-only trigger; recall audited in its own tx; media reads (allow + deny) audited fail-closed; `chat audit verify/tail` | `TestAuditChainVerifies`, `TestTamperedRowIsDetected`, `TestDeletedRowIsDetected`, `TestConcurrentAuditKeepsChainLinear`, `TestRecallIsAudited`, `TestMediaReadsAreAudited`, `TestAuditCommand` |
| A9 | ch16 authN | `internal/auth`: HS256 device tokens (`chat token`), verified at HELLO (user AND device must match) and on `/media`, `/keys`; HMAC-signed CS→core identity, re-signed on forward; all behind `CHAT_AUTH_SECRET` | `TestTokenRefusals`, `TestSignedIdentityHeaders`, `TestHelloNeedsAToken`, `TestCoreRefusesUnsignedIdentity`, `TestForwardIsResigned`, `TestMediaTrustsTheTokenNotTheHeader` |
| A10 | ch16 + E2EE | E1 primitives (`internal/e2ee`), E2 directory (`internal/keys`, `e2e_*` tables), E3 sealed messages + Sender Keys (`cli/crypto.go`, `messages.sealed`, router mode check), E4 protocol v3 + `forPreV3`, E5 encrypted media, E6 safety numbers | see E2EE.md §7; headline `TestServerNeverSeesPlaintext` (with a positive control) |
| A20 | ch10 clocks | `seq:cores` heartbeat and live list scored by Redis `TIME` (Lua) | `TestDirectoryIgnoresWallClockSkew` |

## Decisions

| # | Decision | Why |
|---|---|---|
| D1 | Auth, E2EE and the drain delay are opt-in or default-compatible | DeskFlow (v1) and every existing demo/drill must run unchanged; `TestDeskFlowLive` is the check |
| D2 | Auth failures reuse existing codes: `bad HELLO` (bad_request, no ref) + close; core 401 `forbidden` | No new error code may reach a v1 socket |
| D3 | HS256, not RS256 | One operator runs the login service, CS and core; a third-party verifier is the trigger to switch (README known limits) |
| D4 | The core-call signature covers method, path, identity, time AND sha256(body); a 30s replay window instead of a nonce store | Only an exact replay is possible, and dedupe makes that harmless for SEND; cursors only move forward. (The first version left the body out: the branch review showed a captured call was a 30s licence to send anything as that user.) |
| D5 | Audit writers serialise on one advisory lock; the recall's record is in the recall's transaction; reads fail closed | Linear chain; no recall without a record; an access without a record is what audit rules out |
| D6 | E2EE: Sender Keys for every conversation, 1:1 included | One row per message in the Log (E2EE.md §2); cost: post-compromise security only on rotation |
| D7 | SKDMs travel through an HTTP mailbox (`/keys/mail`), posted before the first message they unlock, not a KEYMAIL frame | No new frame type can reach a v1 socket; ordering "key before message" holds without coupling to `Append` |
| D8 | Content AD = conv ‖ sender user ‖ sender device (not client_msg_id) | `proto.Message` doesn't carry client_msg_id; the sender key's iteration rejects an in-place replay |
| D9 | Keys in their own file `<user>-<device>.keys.json`, saved (fsync) before any key is used | Encrypt-once holds without a single atomic file: a crash wastes an iteration, never reuses a key |
| D10 | v1/v2 get `SealedPlaceholder` at the same seq; plaintext into an E2EE conv is 400 bad_request + ref | A dropped message is a seq hole that makes DeskFlow SYNC forever; a SEND failure is the only ref-carrying ERROR |
| D11 | The E2EE mode is cached per Router: "on" forever (one-way), "off" for 2s | One extra query per conv per 2s on the hot path; documented 2s window |
| D12 | The server never imports `internal/e2ee`; wire shapes live in `proto/keys.go` | The server must not be able to use what it stores |

## Not done here (backlog, see the checklist)

A11 hash ring · A12 hot-conversation drill · A13 latency histograms + burn-rate rules · A14 retry budget · A15 media saga
· A16 etcd lease · A17 Dockerfile/cgroups/kind · A18 read replica + RYW · A19 tracing. E2EE stretch: PQXDH, periodic
rotation, authenticated recall, history transfer, resumable encrypted uploads, KEYMAIL push instead of polling.

## Also built after the first pass

A11 consistent-hash ring (`internal/ring`, zcli `--cs-pick ring`), A13 latency histograms + `chat slo` burn rate,
A14 CS retry budget, A17 Dockerfile + `app` compose profile with cgroup limits, A19 trace propagation
(`internal/trace`, `CHAT_LOG=debug`). Measured: ring moves 18% of keys on 4→5 nodes vs 80% for `% n`; 128 vnodes give
max/min load 1.24 vs 13.7 with one; with every core answering 503 the CS makes 1.11 calls per request instead of 3.

## Fresh whole-branch review (Opus) and what changed

| # | Finding | Resolution |
|---|---|---|
| 1 | Simultaneous first contact: each side overwrote its session with the other's, breaking the next key distribution | Sessions kept as a short list per peer device; decrypt tries each and promotes the one that works (`TestSimultaneousFirstContact`) |
| 2 | A mail's X3DH identity was never checked against the directory | `acceptLocked` requires the directory's identity for that device and the pinned set (`TestForgedSenderIdentityIsRefused`) |
| 3 | Ack "≤ max id" could delete mail that committed late | Ack by explicit ids (`TestAckDeletesOnlyWhatWasRead`) |
| 4 | Reinstall kept serving old one-time prekeys | `PublishKeys` deletes a device's prekeys on an identity change (`TestReinstallDropsOldPrekeys`) |
| 5 | Senders didn't notice a peer's new identity | Sessions and `SentTo` keyed by identity fingerprint; a changed identity rotates the sender key (`TestReinstalledPeerGetsANewKey`) |
| 6 | A replayed/duplicate SKDM rewound a sender key | Installed keys are never overwritten; seen X3DH ephemerals are refused; `Seal` serialised (`TestReplayedFirstMailIsRefused`) |
| 7 | The core-call MAC didn't cover the body (D4 was wrong) | MAC includes sha256(body) (`TestSignedIdentityHeaders` body-swap case) |
| 8 | Plaintext injected into an E2EE conversation looked normal | zcli prefixes it "⚠ NOT ENCRYPTED" |
| 9 | Clock-skew test can't catch a bare `time.Now()` | Comment states exactly what it pins and why one host can't test more |
| 10 | TRUNCATE bypassed the append-only trigger | Statement trigger `audit_log_no_truncate`; tests disable USER triggers to reset |
| 11 | Comments claimed the AD binds client_msg_id | Corrected (D8) |
| 12 | Bundles popped a prekey per device of a user; refill only at startup | Per-device bundle requests; refill after a prekey is consumed |
| 13 | A cancelled leader failed every single-flight follower | Shared load runs on a detached context with a timeout |
| 14 | Every media GET takes the global audit lock | Kept, documented: auditing only the first range would let `bytes=1-` downloads go unrecorded |
| 15 | Two processes as one device would reuse GCM key+nonce | `flock` on the key file (`TestOneProcessPerDevice`) |

**Found by the e2e suite on this branch:** drill 5 lost one of 200 burst messages. The A1 fsync made the burst loop span
the freeze; a 5s mode lookup to the frozen core failed and `sealIfE2EE` refused the message before it was ever queued.
Typed input is now never dropped: an unknown mode in a never-encrypted conversation sends plainly (the server refuses
plaintext in E2EE conversations), a known-encrypted one retries and never downgrades (`TestSendSurvivesADeadKeyDirectory`).
