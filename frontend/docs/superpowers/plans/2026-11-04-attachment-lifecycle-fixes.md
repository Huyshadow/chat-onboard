# Attachment lifecycle fixes

Goal: resolve the three reviewed gaps while retaining persisted paths, attachment metadata and IPC contracts.

Design: use the engine's existing unsaved-message gate for attachment outcome persistence. A failed save restores the uploading state so reconnect or a repeated attach request can retry safely. Apply the session-current predicate before starting and after completing asynchronous engine work. Cancel attachment inspection on retirement, but drain accepted persistence writes before releasing source tokens. Permanent runtime shutdown stops the attachment coordinator; offline pauses remain resumable.

Rejected alternative: waiting for all native hashing and upload promises during stop would let uncooperative I/O block shutdown. Their late results must instead become inert.

Implementation and verification:
- [x] Add failing tests for pending/failed outcome saves, stale hash work, retirement during inspection, and permanent upload stop.
- [x] Implement the engine durability gate and current-session checks.
- [x] Implement cancellable inspection and permanent attachment shutdown.
- [x] Verify source-token retention during pending writes, retry limits, compatibility, lint, typecheck, full tests and Electron attachment flows.

Scope: existing worktree; preserve unrelated staged changes. No schema or IPC changes. User explicitly authorized fixes following the review; execute in this session.

Review: an independent reviewer identified stop during startup with queued attachment commands, and exhausted retry budgets being reset by failed outcome persistence. Regression tests reproduced both before fixes. Stop now invalidates queued commands and opening resources; the coordinator caches terminal outcomes so failed saves can be retried without additional uploads.

Verification: lint, typecheck, all 617 tests, both existing Electron attachment/media-recovery tests, packaging and normal packaged startup passed. The initial sandboxed full suite failed six loopback tests with EPERM; the permitted rerun passed. Packaged Playwright attachment automation was attempted but the app correctly refused its debugging switches. Those attachment scenarios passed under standard Electron instead. No external-backend checks were performed.
