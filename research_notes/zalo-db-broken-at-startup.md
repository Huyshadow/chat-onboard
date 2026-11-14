# Zalo PC: what happens when a SQLite file is already broken at startup (checked 13 Nov 2026)

**Scope.** Zalo for macOS 26.11.10, the shipped `app.asar`, read statically (no live run, no fault injection). Read by hand in the SQLite process bundle, the main process bundle and the split renderer modules; this was not a fresh `rea` run. The IndexedDB path (web build) and the E2EE key reset that follows a corruption were left out.

## The short version

- **There is no health check at startup.** Zalo does not test its SQLite files when the app starts. A broken file is noticed only when the first open or query on it fails.
- **Only two errors count as "broken":** `SQLITE_CORRUPT` and `SQLITE_NOTADB`. Disk full, I/O errors and "busy" are not treated as corruption, and nothing is deleted for them.
- **The fix is always "delete the file and start empty".** Zalo does not try to repair or salvage a broken file. History comes back later from the phone.
- **A broken chat file is silent; a broken core file restarts the app.** One chat's message file is deleted and recreated with no dialog. A broken core database deletes *all* the important databases together, blocks the window and makes the user restart.
- **The local backup-and-restore code is switched off.** The build contains code that copies the databases to a backup folder and restores them on restart, but both switches for SQLite are hard-coded to `false`.
- **Correction to our proposal page:** "a bad file affects one chat" is true only for a per-chat message file. A bad core file wipes every important database.

## How it works, in plain words

Zalo keeps its data in many SQLite files, and a separate helper process (the SQLite process) is the only one that touches them. Every open and every query in that process goes through one small wrapper.

You start Zalo with a damaged file on disk. Nothing happens yet. Then the app opens that file, or runs its first query on it, and SQLite answers "this file is corrupt" or "this is not a database". The wrapper catches exactly those two answers.

The SQLite process then asks the window process one question: how bad is it if this database is gone? Each database and each table carries a setting for this, "partial" or "full". A table's own "partial" setting wins over its database's "full" setting. That is why one chat's message file counts as partial even though it lives inside the core database, which counts as full.

- **Partial.** The SQLite process closes that file's connections, deletes the file and its two side files (`-wal`, `-shm`), opens a new empty file, and builds the tables again. The query that failed is then tried one more time, straight away. The user sees nothing. If the file was a chat's message file, the app writes down the time, and the gap-fill mechanism later pulls that chat's messages from the phone.
- **Full.** The SQLite process closes every connection and deletes all the "full" databases at once, not only the broken one. The window blocks input and shows a recover dialog. For SQLite the dialog has no way to refuse. Confirming closes the databases and relaunches the app. After the relaunch everything is empty; the saved corruption time makes the app ask the phone for a full transfer and resets its sync counters.

A separate, older path covers a database that cannot be opened for other reasons (see section 4).

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant UI as Chat window [FK2X]
  participant AN as Corruption analyzer [Ofqi]
  participant SY as Sync [3OF5, IC3h]
  participant SP as SQLite process (pool and corruption wrapper)
  participant F as Database files
  participant PH as User's phone
  Note over SP,F: No check at startup. Found on the first open or query
  SP->>F: Open the file or run a query
  F-->>SP: SQLITE_CORRUPT or SQLITE_NOTADB
  Note over SP: Any other error goes back to the caller and nothing is deleted
  SP->>AN: analyzeCorruption(database)
  AN-->>SP: PARTIAL or FULL, with the affected databases
  alt PARTIAL (a chat's message file, Sync, Meta, Preferences and others)
    SP->>SY: signalCorruption
    SY->>SY: Save the corruption time when the table is Core.Message
    SP->>SP: Pause the pool and close its connections
    SP->>F: Delete the .db, -wal and -shm of that file
    SP->>F: Reopen an empty file and run the schema migration
    SP->>F: Retry the failed call once, no delay
    SY->>PH: Later, fill the range with reason db_corruption
    PH-->>SY: Messages for that chat
  else FULL (Core index, MsgInfo, Media, Res, Reaction, E2ee, DBState)
    SP->>SP: Close the connections of every pool
    SP->>F: Delete every FULL database (.db, -wal, -shm)
    SP->>UI: signalCorruption
    UI->>SY: Save the corruption time (full)
    UI->>U: Block input and show the recover dialog, no way to refuse
    U->>UI: Confirm
    UI->>SP: closeDB
    UI->>UI: Relaunch the app
    SY->>PH: After restart, full transfer and sync counters reset
    PH-->>SY: Conversations and messages
  end
```

## 1. Is there a startup check for a broken SQLite file?

**Verdict: Likely no (none found).**

- **What we thought:** not checked before.
- **What the code does:** corruption handling is attached to the connection pool, so it runs when an open or a query fails. The only place that runs `PRAGMA integrity_check` is the backup code, which is switched off (section 5). The main process does have a startup health check, but it belongs to the IndexedDB adapter.
- **Why it matters:** a damaged file that still opens is found late, at the first query that touches the damaged page. Our own probe showed the same for our file (opens, then fails later with SQLite error 11).
- **How sure:** the search was by corruption-related names only, so "none exists" is likely, not proven.

## 2. What counts as broken, and what is done about it?

**Verdict: Confirmed.**

- **What we thought:** Zalo records a `db_corruption` missing range and refills from the phone. True, but it skipped the step before that.
- **What the code does:**
  - The wrapper (`wrap` in the corruption invoker) is put around opening a connection and around every query method of the pool.
  - It reacts only to error codes `SQLITE_CORRUPT` and `SQLITE_NOTADB`. Any other error is passed back to the caller unchanged.
  - On a match it deletes the database file, its `-wal` and its `-shm`, for the broken database and for every database listed as affected.
  - The failed operation is retried with no delay. The default is 2 attempts in total, so one retry.
- **Why it matters:** Zalo's rule is simple: a file it cannot trust is thrown away, never repaired. That is only safe because the phone holds the full history. We have a server copy instead, and we move the file aside rather than delete it.

## 3. How far does the damage spread?

**Verdict: Partly true (our page said "one chat").**

- **What we thought:** one file per chat, so a bad file affects one chat.
- **What the code does:**

| | Partial impact | Full impact |
| --- | --- | --- |
| Which data | A chat's message file; Sync, Meta, Preferences, Profile, Search, Storage, SecureLocalstorage, Trust, Qos, ZLog | Core (its index file), MsgInfo, Media, Res, Reaction, E2ee, DBState |
| What is deleted | Only the broken file | Every full-impact database, for the signed-in user |
| What the user sees | Nothing | Input blocked, recover dialog, forced restart |
| After that | Empty file reopened, tables rebuilt, query retried once | App relaunches empty; full transfer from the phone |
| Order of steps | Tell the window first, then delete | Delete first, then tell the window |

- **Why it matters:** the per-chat file layout limits damage only for message rows. The conversation list, receipts, reactions and encryption sessions sit in full-impact databases and go together.

## 4. What if the database cannot be opened for another reason?

**Verdict: Confirmed for the dialogs; the trigger is only partly traced.**

- **What the code does:**
  - The data layer reports "open failed" in three cases: a schema version error, missing tables, and too many attempts to reopen a connection.
  - The main process handles this once per run: it brings the window forward and sends a forced-restart signal.
  - First failure: a restart dialog. Confirming closes the databases and relaunches.
  - Second failure within 24 hours (a counter kept in local storage), or missing tables: the dialog offers "reset database" as well as "restart".
  - Version error: the dialog cannot be closed and sends the user to the update page.
  - If the SQLite native library itself fails to load, the main process sets a flag and notifies the window. Search stops using that channel. The rest was not traced.
- **Why it matters:** this is the nearest thing Zalo has to our "Try again / Reset chat data" screen, and it also escalates from retry to reset.

## 5. Does Zalo restore from a local backup?

**Verdict: Wrong for this build (the code exists but is off).**

- **What we thought:** not known before.
- **What the code does:** there is code to copy every database with `VACUUM INTO` into a temporary backup folder, verify each copy with `PRAGMA integrity_check`, promote it to `_production_bu`, and on the next start copy it back over the live folder when a "need restore" flag is set. In the main process the SQLite version of this service is chosen by a constant that is `false`, so an empty stand-in class is used. The same constant is `false` in the SQLite process bundle.
- **Why it matters:** the phone is the only recovery path. Zalo built a local backup and is not using it in this release, which hints at cost or risk they did not accept (opinion).

## What we would do differently (opinion)

- Keep our "move aside, do not delete" reset. Zalo can delete because the phone has everything; our unsent messages and drafts exist only in the file.
- Copy the narrow error test. Treating only "corrupt" and "not a database" as broken, and never disk-full or I/O errors, avoids wiping good data on a full disk.
- Copy the single retry after rebuild for data that can be refetched, so the caller does not see the failure.
- Do not copy the silent delete for anything holding unsent work.

## Still unknown

- Which exact SQLite errors lead to the "too many reopen attempts" signal. Settle by tracing callers of `handleExceedingLimitInReopeningDBConnection`.
- What the "reset database" restart (`restartByZAM`) deletes. Settle by reading that function in the main process.
- What happens when the SQLite process itself crashes. The main process can kill and recreate a helper process; the restart rule was not read.
- Whether a wrong encryption key is treated as corruption. SQLCipher usually reports a wrong key as "not a database", which would trigger the delete. Likely, not checked.
- Whether any startup check exists under another name (section 1).
- All of this is static reading. A live test (damage a copy of a file, start the app) would confirm the dialogs and the order of events.

## Corrections to earlier pages

Applied to the repo notes on 14 Nov 2026 (`zalo-pc-db-guide.md`, `zalo-reliability.md`, `zalo-local-history-tradeoffs.md`, the Database Table Design copy and the proposal full-version copy).


- **Proposal page, "When the local database is broken", comparison table:** "One file per chat, so a bad file affects one chat" is true only for message files. "Repair starts by itself" is true for a chat file; for a core file the user must confirm a restart.
- **`zalo-pc-db-guide.md`, "Corruption impact" column:** FULL was described as "the app treats it as serious". It means: all FULL databases are deleted together and the app restarts.
- **`zalo-reliability.md` and `zalo-local-history-tradeoffs.md`:** "a corrupt file affects one chat" needs the same limit.

## Evidence

Paths are inside the unpacked `app.asar`. The bundles are minified to one line, so entries give the function and a short excerpt instead of a line number.

- **Error test** — `main-dist/utility-process-sqlite.js`, corruption invoker: `CORRUPTION_ERROR_CODE=[L.SQLITE_CORRUPT,L.SQLITE_NOTADB]`; `handleError(e){… if(this.isCorruptionError(e)) … await this.onCorruptionDetected(this.databaseFullName)`.
- **Wrapper on open and queries** — same file, connection pool constructor: `this.createConnection=s.wrap(t)`; `this.run=this.queueWrap(s.wrap(this.rawRun.bind(this)))`, likewise `runs`, `all`, `get`, `serialize`, `optimizedAll`.
- **Retry count** — same file, `wrap(e,t)`: `(null==t?void 0:t.maxRetry)||2,0` (attempts, delay in ms).
- **Delete** — same file, `resolveCorruption(e)`: `getAllDatabaseFilePaths([e.databaseCorrupt,...e.databaseImpacts])`, returning `[n.fullDBpath,n.fullShmPath,n.fullWalPath]`, then `removeMulti(t)`. Log text: "Will remove database files".
- **Full vs partial order** — same file, `onCorruptionDetected`: `case te.FULL: await this.handleCorruptionFullImpact(t), this.corruptionSignalProducer.signalCorruption(t)`; `case te.PARTIAL: this.corruptionSignalProducer.signalCorruption(t), await this.handleCorruptionPartialImpact(t)`.
- **Partial reopen** — same file, pool `onAfterResolveCorruption`: `e.reopen()` for each connection, then `this.checkSchemaMigration(!0)`.
- **Impact analysis** — renderer module `Ofqi` (SQLite corruption analyzer), `processAnalyzeCorruption`: table or database `IMPACT_PARTIAL` gives `{type:PARTIAL, databaseImpacts:[]}`; otherwise `{type:FULL, databaseImpacts: await this.getAllDatabaseCorruptFullImpact(e)}`.
- **Restart dialog** — renderer module `FK2X` (main chat window), `_handleReceiveCorruptionEvent`: `e.corruptionInfo.type===FULL && this._handleRestartToResolveCorruption(e.options.allowRejectRestart)`; that function calls `setLastDBCorruption(Date.now())`, blocks input, and on confirm `closeDB(()=>a.restartWithoutRestoringBackup())`. Module `YdFT` builds the SQLite event with `allowRejectRestart:!1`.
- **Sync after corruption** — renderer module `3OF5` (sync), `handleDbCorruption`: sets `SqliteDBCorruptionFullTimestamp` for FULL, `SqliteMessageDBCorruptionTimestamp` when database is `Core` and table is `Message`; log text "Should transfer full due to db corruption". Module `IC3h` (sync settings), `checkDatabaseCorruption`: if the last corruption is newer than the last sync, `minSeq:0,maxSeq:0`.
- **Open-fail signals** — renderer module `9FvS` (data-layer error handler): `NOTIFY_OPEN_DB_FAIL` posted with `"VersionError"`, `"zkey-miss-object-store"`, or no reason from `handleExceedingLimitInReopeningDBConnection`.
- **Open-fail handling** — `main-dist/main.js`, `onOpenDbFail`: `Fe==Re&&Ne&&!at&&(at=!0,tn(Ne),Ne.webContents.send("os-force-restart",e,t))`. Renderer `FK2X`, `_needRestart`: `dbResettablePC()` count `>=2` or `"zkey-miss-object-store"` leads to `_showResetDBOrNot`; version errors lead to dialog type 7 and `openUpdatePage()`. Module `dThN`, `dbResettablePC`: counter in key `z_lspop_faildb`, window `864e5` ms.
- **Backup switched off** — `main-dist/main.js`, module `5Mby`: `const d=!1` exported as `f`; the SQLite backup service is registered as `Et.f ? class{…restoreBackup…} : Ot` where `Ot` has empty methods. Same module in `utility-process-sqlite.js`: `const l=!1` exported as `f`.
- **Backup check** — `main-dist/utility-process-sqlite.js`: `VACUUM main INTO ?`, then `PRAGMA main.integrity_check`; log texts "Valid backup -> Approved" and "Invalid backup -> Delete".
