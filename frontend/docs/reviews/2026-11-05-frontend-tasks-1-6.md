# Independent review: frontend architecture Tasks 1–6

Reviewed 2026-11-05. Range: `849f26f..046e059`, with integration checked on
Task 10 (`48be408`). Scope includes the original core extraction and legacy
cleanup around Tasks 1–6. Tasks 7–9 had a separate earlier review.

The reviewer read the implementation against the accepted architecture plan,
independently ran 97 affected tests, and reproduced two Important recovery bugs.
No Critical issue was found. Both findings were fixed on the Task 10 branch;
a follow-up review approved the fixes after the additional race regressions
below. The reviewer independently reran 48 affected tests on the revised code.

## Resolved: renderer database access after automatic recovery

A DB worker crash during initial opening could leave `dalConfiguration` null.
The host could reopen automatically and start the chat worker while renderer
history, drafts and search remained denied until another configure/resume.

`src/main/application/chat-session.ts` now accepts the recovered database only
for the configuration that actually issued its keyed open. It restores DAL
readiness and retargets waiting windows before starting chat. Tracking the open
request's generation also prevents a recovered old identity's database from
being accepted after a newer identity changes settings in memory but fails to
save them.

The existing recovery test first failed on missing DAL readiness. A new
failed-settings/recovered-old-target regression also failed before the final
fix, then passed. Both are in `desktop-session-application.test.ts`.

## Resolved: attachment durability failures can strand the queue

A failed first-hash save or completed-upload outcome save left the entry
`uploading`, without an automatic retry. Retry/discard commands could not act
on that entry, and following messages waited indefinitely on a healthy socket.

The engine now returns durability confirmation for upload success/failure.
The attachment coordinator retries storage separately from HTTP, retaining the
same hash candidate and completed media outcome. It revalidates a source before
HTTP work, but replays a completed HTTP outcome directly without retransferring
or requiring the source again. Automatic storage retries stop after eight
retries; a persistent storage failure keeps the queue held and reports
`persistence_unavailable`. A later kick/reconnect can try again safely.

The follow-up review found another race: reconnect could skip an entry while an
old outcome save temporarily marked it pending/failed; rollback then stranded
it after its runner was cancelled. Failed cancelled confirmations now wake the
current runner when the connection is active, preserving the cached outcome.
Stop and offline cancellation still prevent background retries.

Eight new engine/coordinator regressions cover hash recovery, completed and
terminal outcome recovery, bounded retries, source changes, stop cancellation,
and reconnect during pending success/failure saves. All failed before their
respective fixes and passed afterward. An existing runtime regression now
advances the scheduled retry instead of manually attaching again.

## Deferred minor

A cancelled runner whose durability save succeeds can retain its cached hash
and outcome until session stop. The entry is already pending/failed, so it does
not repeat an upload; explicit retry clears a failed entry's cache. This is a
minor resource cleanup, not a remaining correctness blocker.

## Evidence limits

Historical missing red-first runs for Tasks 6 and 8 remain missing; the new
regressions do not recreate that evidence. Full native packaged UI smoke and
real system-keychain behavior remain unverified because computer-use access to
Chat Learning was not approved. Packaged startup and production-output tests
are separate evidence. Retired legacy imports, external backend implementation,
and Tasks 7–9 policy correctness were outside this review's scope.
