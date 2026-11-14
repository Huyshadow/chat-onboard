# Zalo Web storage: public shipped-code evidence

Inspected on 2026-11-12. Scope: unauthenticated HTML and JavaScript downloads only; inert parsing and source reading. No login, browser profile, user databases, message content, or key material was accessed. This supplements the PC guide; it does not claim runtime observation.

## Result

**[observed: shipped code]** The current public `chat.zalo.me` release includes an IndexedDB implementation, registers it with the DAL, and defaults absent adapter settings to IDB. This is independent web-release evidence, stronger than finding `useIdb` configurations inside a desktop bundle. **[unresolved: runtime]** No authenticated session was run, so which adapter any existing account actually selects, which databases it opens, and which message writes it executes remain unobserved.

`https://web.zalo.me/` failed DNS resolution both in normal retrieval and an escalated retry; the web retrieval tool also could not open it. No redirect from that hostname was observed. The successfully inspected public entry point was `https://chat.zalo.me/`.

## Acquisition and identity

The landing HTML declares `window.__ZaBUNDLENAME__ = 'WEB'`, references the render bundle below, and declares worker filenames with build token `081738ba2350940a6b28`. The render webpack runtime's public path is the CDN `/v1/` URL below; its chunk map names `web-startup.a00a02c532982ab4915a.js` plus chunks 0, 1, 9 and `default-trusted-device-bridge-web-startup`. The render entry statically requests these startup chunks. The directly embedded `default-embed-render` chunk was fetched from its HTML script URL. CDN workers were resolved against that public CDN path; merely retrieving `dal-worker` does not establish it was launched.

The startup code's log-session declaration contains version `26.11.10`, `production-release`, and build marker `e76617e2f46186ecb144b83ab2688a6c7e10f701`. These are artifact-declared labels, not an independently authenticated release identity. SHA-256 below identifies the exact fetched bytes. Scratch files are temporary and may be removed later.

| Artifact | Public URL | Bytes | SHA-256 |
|---|---|---:|---|
| landing | [landing](https://chat.zalo.me/) | 4991 | `7cb634703d2c766feb074cd195f9db2e47f5554625f88330537514e083f40bc4` |
| render | [render](https://zalo-chat-static.zadn.vn/v1/render.081738ba2350940a6b28.js) | 203673 | `b9244a51f741d50d7f4cb75d827726f1ee4ffd28672aab7d1bba2ae39dbf5553` |
| dal-worker | [dal-worker](https://zalo-chat-static.zadn.vn/v1/dal-worker.081738ba2350940a6b28.js) | 53744 | `67ff4abff36f1824464b3a781a493552f59ff38d7147cf4277fe13ae528a5c07` |
| 0.c94b307c60405fc53745.js | [0.c94b307c60405fc53745.js](https://zalo-chat-static.zadn.vn/v1/lazy/0.c94b307c60405fc53745.js) | 1903 | `dd981837fd1e86057e5752deba4e5c0a57aedc074def69316b8733019d23b7f7` |
| 1.c72c0957b455ab70b73c.js | [1.c72c0957b455ab70b73c.js](https://zalo-chat-static.zadn.vn/v1/lazy/1.c72c0957b455ab70b73c.js) | 16302277 | `29784a88e51221a64f854b059e49e68707ae58cee7a4114bc722ce028a887bf1` |
| 9.0d5fb520ed26de83653f.js | [9.0d5fb520ed26de83653f.js](https://zalo-chat-static.zadn.vn/v1/lazy/9.0d5fb520ed26de83653f.js) | 1457 | `3716c066aa472649a7b2050fc5872d759bd47793a9c800fe111fdd81eee7bf96` |
| default-embed-render.0f437fad1343714f4897.js | [default-embed-render.0f437fad1343714f4897.js](https://zalo-chat-static.zadn.vn/v1/lazy/default-embed-render.0f437fad1343714f4897.js) | 946093 | `d9b8e96d5fba1d18cb992569c57b41b2dbc6b4b1e194bb17cee312cccfe4dfcb` |
| default-trusted-device-bridge-web-startup.cc5992c1dd3c583c7102.js | [default-trusted-device-bridge-web-startup.cc5992c1dd3c583c7102.js](https://zalo-chat-static.zadn.vn/v1/lazy/default-trusted-device-bridge-web-startup.cc5992c1dd3c583c7102.js) | 10640 | `6ce43f982ab12d73ee87c3f6377017f7ce598d04e4273b40147b7bd7eb923ec2` |
| web-startup.a00a02c532982ab4915a.js | [web-startup.a00a02c532982ab4915a.js](https://zalo-chat-static.zadn.vn/v1/lazy/web-startup.a00a02c532982ab4915a.js) | 2393291 | `5dc90183d21e826518884e9b67e74d9d265593816952984e9d4ac0cde132cf01` |

## Rebuild and safe manifest

The metadata-only [manifest](zalo-web-storage-manifest.json) records URL, scratch path, size and hash for each resource; it contains no bundle bodies or account data. No downloaded bundles are vendored into this repository. Re-fetch each manifest URL with `curl -fL --max-time 45 URL -o SCRATCH_FILE` without cookies or authorization headers, then verify SHA-256 against the manifest before interpreting offsets. Resources can change or disappear; a changed hash requires fresh citations rather than reusing this report's offsets. The landing page's URL remains a moving entry point.

For module reconstruction, run `node --max-old-space-size=4096 research_notes/zalo-tools/split.mjs BUNDLE OUTPUT_DIR` on the three substantive chunks (`1`, `default-embed-render`, `web-startup`). Module files retain webpack IDs in their first comment. Inspect exact module/function anchors above; do not execute any fetched code. The splitter depends on the existing local `oxc-parser` installation described in the handoff.

## Precise code citations

Locations below use the named public bundle and webpack module ID; offsets are **zero-based byte offsets in the fetched original bundle**, not offsets in a pretty-printed reconstruction. Function names and short anchor strings disambiguate minified symbols. Source inspection, not graph reachability, supports the statements.

| Bundle | Module / function or declaration | Original byte offset | Observed fact |
|---|---|---:|---|
| `web-startup.a00a02c532982ab4915a.js` | `qLCR / startup call` | 2148184 | After application start, invokes imported +eUS.a with run mode. |
| `web-startup.a00a02c532982ab4915a.js` | `+eUS / h` | 645 | Installs ycTR config factory/base config for non-Background, known run modes. |
| `1.c72c0957b455ab70b73c.js` | `ycTR / f` | 15430295 | IDB branch chooses Core.useIdb; same switch maps all 15 named logical DBs to IDB configs. |
| `web-startup.a00a02c532982ab4915a.js` | `5yGw / getCurrentConfig` | 44173 | Obtains adapter type from user-scoped/shared settings, then calls installed config factory. |
| `1.c72c0957b455ab70b73c.js` | `JTyQ / constants` | 5502004 | Both absent-setting default and legacy-state default are IDB. |
| `web-startup.a00a02c532982ab4915a.js` | `qLCR / Ne.getStates` | 286113 | Reads adapter state; null state builds shared and legacy-user entries using JTyQ.c. |
| `web-startup.a00a02c532982ab4915a.js` | `qLCR / Ne.getAdapterTypeOfUserScopedDatabases` | 286873 | Missing user entry is assigned JTyQ.b; existing saved state is returned. |
| `web-startup.a00a02c532982ab4915a.js` | `qLCR / adapter import` | 291256 | Web startup imports the IndexedDB adapter implementation. |
| `web-startup.a00a02c532982ab4915a.js` | `cF85 / L.create` | 167671 | Opens IndexedDB with configured name/version; onupgradeneeded invokes upgrade; success invokes async upgrade/validation. |
| `web-startup.a00a02c532982ab4915a.js` | `cF85 / R._createTable` | 166519 | Creates IDB object store from table physical name, primary key path/autoIncrement; creates secondary indexes. |
| `web-startup.a00a02c532982ab4915a.js` | `cF85 / V._insertOrReplace` | 180237 | Gets READWRITE transaction, calls objectStore(table.physicalName).put(toDB(...)); outside explicit transaction resolves after transaction completion. |
| `web-startup.a00a02c532982ab4915a.js` | `cF85 / Q.createAdapter and registration` | 187259 | Adapter factory registered as x9oK.b. |
| `default-embed-render.0f437fad1343714f4897.js` | `oRsZ / Core IDB config` | 610249 | Core IDB name template is zdb + user ID; base version 77, milestone 51; useIdb resolves 77 versus fallback 76. |
| `default-embed-render.0f437fad1343714f4897.js` | `oRsZ / Message declaration` | 585846 | Logical Message object store, primary msgId; secondary indexes include conversation/time/msgId, cliMsgId, status/time. |
| `default-embed-render.0f437fad1343714f4897.js` | `oRsZ / Message SQLite config` | 591236 | Conversation partitionField is SQLite-specific; IDB configuration does not declare that per-conversation partition. |
| `default-embed-render.0f437fad1343714f4897.js` | `teaq / computeDatabaseName` | 819425 | Replaces session/table tokens and joins using adapter separator. |
| `default-embed-render.0f437fad1343714f4897.js` | `UK4g / separators` | 376486 | IDB separator is underscore, SQLite separator slash via xI/L.b. |
| `default-embed-render.0f437fad1343714f4897.js` | `u1B6 / resolveVersion` | 821565 | Returns new or fallback version according to gate; current server gate value unobserved. |

**[inferred from naming code]** Core's IDB database name is `zdb_<userId>`. This is a database name in the browser's origin storage, not a desktop filesystem path. The actual opened names and browser-managed files were not inspected. Message storage is declared in that Core database; the desktop claim of one SQLite Message file per conversation cannot be transferred to IDB.

## Comparison with the desktop shared schema

Compared with the existing PC scratch module `scratchpad/all/oRsZ.js` (from the handoff's v26.11.10 extraction): both declare 45 `tableName` values in the same order, both declare Core SQLite 13/fallback 12 and IDB 77/fallback 76, and both retain IDB and SQLite-specific Message configurations. Module bytes differ, so these are matching selected declarations, not a claim of identical releases or behavioral equivalence.

A concrete target difference exists in the exported Core schema: desktop appends `ie.TempBlob=ee`; this web chunk appends `ie.ZInstant=J`. Both module texts contain declarations for those tables, so a text-string inventory alone would miss the actual selected exports. The shared schema pattern does not imply identical logical table availability on every target. Web `ycTR` still maps Core, MsgInfo, Qos, Reaction, Search, Storage, Res, SecureLocalstorage, ZLog, Media, E2ee, Sync, Trust, Profile, Preferences through target-specific configs.

The web Message IDB config also declares versioned field transforms (BasicEncryption and AESCBCEncryption) while its SQLite-specific config declares its own transforms and `partitionField:toUid`. These are static transform declarations only. No key source, values, derivation, ciphertext, or live encryption behavior was examined; this pass cannot establish that browser persistence is plain or equivalent to SQLite page encryption.

## REA evidence and limitations

Used the reverse-engineer-anything skill and the connected REA `analyze_javascript_application` on five exact reconstructed module files: cF85, 5yGw, +eUS, ycTR, oRsZ. Parent evidence ID: `ev_2cfc9b5b879c984a5054981fcc28af9d2aead8e87252a81f02c7e21057e1ccb0`; summary projection: `ev_9f13fa9d02bb23518272d486a9a5676f2b3e8d5c742d0fb12d06eddcee54e675`. Scratch-directory artifact SHA-256 at analysis time: `b5e4a2077f666d40c101321c06adb345dee61549d49a4ce0959d3afb232ab306`. Reconstruction used the existing inert webpack splitter; fetched original-bundle hashes and offsets above remain the primary provenance.

REA parsed all five selected files without parse failures; graph coverage is partial. It reported 3,454 application unknowns, 45,550 semantic unknowns and 3,454 inventoried files outside analysis scope. Minified cross-module calls and later manual reads of qLCR/JTyQ/naming declarations are not automatically validated by that graph. No bundle bootstrap, script, worker, database operation or target application was executed.

Answered: public web-release IDB implementation, default adapter settings, Core naming/config schema and selected desktop differences. Partially answered: selected startup/config/adapter chain from static calls. Unresolved: account-specific adapter choices; reachable authenticated message-write call chains; server gates/migrations in operation; real store contents, retention/quota/eviction, persistence grants and browser filesystem layout; whether all other logical DB configs match PC; optional web.zalo.me host behavior.
