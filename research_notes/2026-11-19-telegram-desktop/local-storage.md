# Telegram Desktop 7.4.4: what it stores on disk and how it recovers

Date: 2026-11-19. Source: `tdesktop-v7.4.4` (git `bf4f714`, `core/version.h:25-26` `AppVersion = 7004004`, `"7.4.4"`), matching `/Applications/Telegram.app` (`CFBundleShortVersionString = 7.4.4`). The app was not launched, so there was no `tdata` to look at. Everything below comes from the source code and the binary's strings.

## Plain-words summary

Telegram Desktop has **no message-history database**. It does not use SQLite or any other message store. Messages, chat lists, read state (`_inboxReadBefore`/`_outboxReadBefore`), reactions and outgoing messages that are still sending exist **only in memory**. They are fetched again from the server on every launch. Only small things go to disk:
- the login (MTProto auth keys plus a little config)
- settings
- **drafts**
- sticker, GIF and emoji lists
- recent hashtags
- the "downloaded file → local path" map
- themes and the language pack
- a per-message widget key/value store (`tgw/`)

Media bytes go into two **encrypted cache databases** (`cache`, `media_cache`). Each one is an append-only binlog index plus one encrypted file per blob. Old entries are dropped by size and by age (defaults: 1 GiB and 31 days).

Every small file is written as `TDF$` magic + version + payload + MD5. The payload is AES-256-IGE encrypted with a 256-byte "local key". The write goes through `QSaveFile` (write a temp file, then rename) to a file whose name ends in **`s`**. The older `0`/`1` two-file scheme is still read but is now only a fallback.

On startup, a file that is unreadable or corrupt is **treated as missing**. Settings go back to defaults, a draft is dropped, a bad cache entry is deleted and downloaded again. If the account files (`key_data`, `map`, auth data) are lost, the user is simply **logged out**. Nothing is lost on the server side, because the server is the source of truth.

Encryption is real only when a local passcode is set. Without one, the local key is wrapped with a key derived from an **empty passcode** plus a salt stored right next to it. In that case the encryption only hides the data; anyone who copies `tdata` can read it.

> Note: `Telegram/lib_storage` (the cache DB and the `TDEF` encrypted file) is a git submodule that is not checked out in the local tree. I cloned the exact pinned commit `ccdc72548a5065b5991b4e06e610d76bc4f6023e` (2024-07-07) into the scratchpad to cite it. Citations below that start with `lib_storage/` point to that clone, at `/private/tmp/claude-501/-Users-lap15231-Desktop-Onboarding-Project-chat-onboard/d91f1547-8ee6-47a1-955d-75cf1c1a661c/scratchpad/libs/lib_storage/`. The binary's assert strings and source paths match that code (see the binary evidence section).
>
> This tree is **not stock upstream**. It adds an Argon2id/scrypt passcode wrap, a wallet keyring and a `tgw` widget storage. These additions are compiled into the installed binary (see binary evidence).

All other paths are relative to `tdesktop-v7.4.4/Telegram/SourceFiles/`.

---

## 1. What is persisted and what stays in memory

### Layout of `tdata/` (under `cWorkingDir()`; on macOS normally `~/Library/Application Support/Telegram Desktop/`)

| Path | What it holds | Key / encryption | Cite |
|---|---|---|---|
| `tdata/settings{s,0,1}` | Global app settings: window, theme keys, language-pack key, background, and similar | `SettingsKey` = PBKDF2-SHA1 of an **empty** passcode, 4 iterations, with the salt stored in the same file | `storage/localstorage.cpp:356-428`, `:430-460`; `config.h:15-17` |
| `tdata/key_data{s}` (`"key_" + dataName`, dataName defaults to `data`) | Domain key file: open-wrap salt, the encrypted local key, 0–1 passcode wraps (Argon2id or scrypt), and the encrypted account index list (count, account indices, active account) | Local key wrapped by the empty-passcode key or the passcode key | `storage/storage_domain.cpp:37-45, 73-77, 492-679, 691-715` |
| `tdata/wallet_keyring_data` | Wallet device keyring (fork addition) | Local key | `storage/storage_domain.cpp:79-81, 775-815` |
| `tdata/<16-hex>{s}`, e.g. `D877F783D5D3EF8Cs` for `data` | MTP authorization: user id, main DC, **auth keys per DC** (`dbiMtpAuthorization`) | Local key | `storage/storage_account.cpp:122-130, 1202-1240` |
| `tdata/<16-hex>/` (per account, `ToFilePart(md5(dataName))`) | Account folder, see below | | `storage/storage_account.cpp:181` |
| `…/map{s}` | Index of every other per-account file: file keys for drafts, cursors, stickers, GIFs, settings, locations, and so on, plus the serialized self user | Local key; the first two blobs are empty in the modern format | `storage/storage_account.cpp:77-111` (lsk enum), `:637-817` |
| `…/configs` (`config` + `s`) | MTP config (DC options and similar) | Local key | `storage/storage_account.cpp:1242-1260` |
| `…/<random 16-hex>{s}` per key | One file per item: **drafts per peer** (`lskDraft`), draft cursors, prefs, locations (download path map), user/session settings, installed, featured, recent, faved and archived stickers, masks, custom emoji, saved GIFs, recent hashtags and bots, export settings, trusted peers, search suggestions, round-video placeholder, inline-bot downloads, media playback positions (max 256), bot storages, webview tokens, wallet engine storages | Local key | lsk list `storage/storage_account.cpp:77-111`; drafts `:1340-1437`; playback `:54, 3152-3228` |
| `…/tgw/index{s}` + record files | Per-message **widget** key/value storage and heights (fork addition). Only server message ids are kept | Local key | `tgw/tgw_storage_disk.cpp:19-48, 121-144, 310-320` |
| `tdata/user_<dataName>/cache/` | Small-media cache DB: images, stickers, voice, round video, animations; blobs ≤ 10 MiB | Local key used as the AES-CTR master key | `storage/storage_account.cpp:136-142, 1879-1902`; `data/data_types.h:61-65`; `storage/file_download.h:30` |
| `tdata/user_<dataName>/media_cache/` | "Big file" cache DB: streaming video/audio parts, lottie and custom-emoji renders, preloaded video | Same | `storage/storage_account.cpp:1925-1938`; `data/data_streaming.cpp:110`; `data/data_media_preload.cpp:103-140`; `chat_helpers/stickers_lottie.cpp:66` |
| `tdata/temp_<dataName>/` | Temporary download/upload files; deleted on reset | none | `storage/storage_account.cpp:182, 896` |
| `tdata/shortcuts-default.json`, `tdata/usertag`, emoji and theme files | Miscellaneous | none | `core/shortcuts.cpp:238`, `core/launcher.cpp:196` |

The `cache` and `media_cache` share the in-memory `Storage::Databases` registry (`data/data_session.cpp:315-320, 357-358`).

### Not persisted: kept in memory only and refetched from the server

- **Message history.** `History` keeps its items in memory (`history/history.h:695-697`: `std::unordered_set<std::unique_ptr<HistoryItem>> _items`, `std::unique_ptr<Data::HistoryMessages> _messages`). `Data::Session` keeps `std::unordered_map<PeerId, Messages> _messages` (`data/data_session.h:1269`). There is no `lsk*` key for messages (`storage/storage_account.cpp:77-111`). The only storage call in `history/history.cpp` is `writeDrafts` (`history/history.cpp:520`). Shared-media and user-photo indexes are an in-memory `Storage::Facade` (`main/main_session.cpp:116`; `storage/storage_facade.cpp:17-40`).
- **Read state.** `History::_inboxReadBefore` and `_outboxReadBefore` are `std::optional<MsgId>` members (`history/history.h:688-689`). They are never serialized.
- **Reactions.** `HistoryItem::_reactions` is an in-memory `Data::MessageReactions` (`history/history_item.h:829`). The only reaction-related value saved locally is the user's extra favourite reactions in session settings (`main/main_session_settings.h:258`). Reaction images can end up in the media cache as ordinary stickers or emoji.
- **Outgoing unsent messages.** Pending sends are tracked through `registerMessageRandomId` and `_sentMessagesData` (`data/data_session.h:641-642, 1287`). Nothing writes them to disk. If you quit while a send is in flight, the message is gone; only the text left in the **draft** survives. Drafts are also synced to the cloud (`history/history.cpp:516-521`, `apiwrap.cpp:2371`).
- **Chat list, peers, users.** In memory only. The one exception is the account's own user (`lskSelfSerialized`, `storage/storage_account.cpp:99, 718`).

After a restart the client fills these again from the network (`api/api_updates.cpp:241-244` getDifference timers, plus the normal dialogs and history requests).

---

## 2. File format, encryption and atomic writes

### 2a. Small files (`TDF$` format): `storage/details/storage_file_utilities.cpp`

**On-disk layout.** `"TDF$"` (4 bytes) + `qint32 AppVersion` + body + `MD5` (16 bytes). See `:28-29` (magic), `:285-300` (header), `:192-193` (body then MD5).

- The body is a sequence of `QDataStream` `QByteArray` blobs (`writeData`, `:685-697`).
- The MD5 covers: the body (length-prefixed blobs), then `int32 dataSize`, then `version`, then the magic (`:705-722`; it is verified on read at `:833-843`).
- The MD5 is a **corruption check, not authentication**.

**Encrypted blob.** `PrepareEncrypted` (`:732-751`):
1. The plaintext is `uint32 len` + data, padded with random bytes to 16.
2. The prefix is `msgKey` = the first 16 bytes of `SHA1(plaintext)`.
3. The body is AES-256-IGE, keyed by the old MTProto v1 KDF (`prepareAES_oldmtp`) from the 256-byte local key and `msgKey` (`mtproto/mtproto_auth_key.h:85-90`, `:106-110`).

When decrypting, the code checks that `SHA1(decrypted)[0:16] == msgKey` (`:864-901`). This acts as the integrity/"wrong key" check, and it fails with "incorrect password?" (`:879-881`).

**Keys:**
- **Local key.** 256 random-derived bytes made at first start (`storage/storage_domain.cpp:384-395`, via `CreateLocalKey` = SHA512 prehash + PBKDF2-HMAC-SHA512, 1 iteration if there is no passcode and 100 000 otherwise, `storage_file_utilities.cpp:445-465`).
- **Wrapping.** The local key is wrapped in `key_data`:
  - The **open wrap** uses `CreateLocalKey(empty, openSalt)` (`storage/storage_domain.cpp:519-523, 554-560`).
  - The **passcode wrap** uses Argon2id (64 MiB, t=8, 1 lane) or, as a fallback, scrypt (N=131072, r=8, p=1). The parameters are stored next to each wrap (`storage_file_utilities.cpp:48-65, 505-619`). There is a generation/commit counter so that a crash in the middle of a passcode change rolls back (`storage/storage_domain.cpp:538-552`).
- **Global `settings`.** Uses a separate `SettingsKey` = PBKDF2-SHA1 of an empty passcode, 4 iterations (`storage/localstorage.cpp:391`; `config.h:16`). In practice this is obfuscation only.
- **Without a passcode, everything in `tdata` can be decrypted by anyone who copies the folder.** The salt and wrapped key sit in `key_data`.

**Atomic-write scheme** (`WriteManager::writeNow`, `storage_file_utilities.cpp:182-247`):
1. **Primary path.** Open a `QSaveFile` for `<base>s`, write header + data + MD5, then `commit()`. `QSaveFile` writes to a temp file and renames it over the target atomically. On success it deletes the legacy `<base>0` and `<base>1` (`:203-221`).
2. **Fallback** if `QSaveFile` cannot open or commit:
   - write `<base>0`
   - `FlushFileData` (fsync)
   - close and delete `<base>1`
   - `RenameWithOverwrite(<base>0 → <base>s)`
   - if the rename fails, delete `<base>s` and log (`:223-246`)
3. **Queueing.**
   - Writes run on a dedicated background thread (`crl::object_on_thread<WriteManager>`, `:117-129, 330-381`).
   - Queued writes to the same file are **coalesced**: last write wins. Coalescing stops at the last removal in the queue (`:135-164`).
   - `writeSync` drains the earlier queue and writes at once (`:166-175`). It is used for the key file whenever the secret changes (`storage/storage_domain.cpp:717-735`).
   - `map` writes are debounced by 1 s (`storage/storage_account.cpp:52, 625-635`).
   - On quit, `Local::finish()` → `Manager.stop()` → `sync()` flushes the queue (`storage/localstorage.cpp:347-350`, `storage_file_utilities.cpp:365-379`, `core/application.cpp:293`).

**Reading** (`ReadFile`, `:753-862`):
- If `<base>s` exists, **only it is tried**: `toTry[1]` stays empty (`:761-763`).
- Otherwise, the legacy path applies:
  - try `0` and `1`, newest mtime first (`:764-783`)
  - after one succeeds, delete the other (`:855-857`)
- Each candidate is checked for magic, version ≤ AppVersion (newer files are refused), and MD5 (`:795-843`).
- **So the `0`/`1` pair is now only for reading old files.** The modern path keeps a single copy (`s`) and depends on the atomic rename rather than on a backup.

**File names.** A 64-bit random `FileKey`, written as 16 hex digits with the low nibble first (`ToFilePart`/`GenerateKey`, `:385-424`). `ClearKey` removes all three suffixes (`:426-435`).

### 2b. Cache DB files (`TDEF` format): `lib_storage/storage/storage_encrypted_file.cpp`, `storage_encryption.cpp`

**Header:**
- `"TDEF"` in the lock bytes (`kSkipBytes`)
- then a 64-byte random **salt** in plaintext
- then an encrypted `{format, reserved, appVersion, SHA256(key ‖ header)}` (`storage_encrypted_file.cpp:20-36, 108-136`)
- A checksum mismatch → `Result::WrongKey` (`:138-170`)

**Cipher.** AES-256-CTR (`CRYPTO_ctr128_encrypt`), random-access by block offset. `aesKey = SHA256(key[0:128] ‖ salt[0:32])` and `iv = SHA256(key[128:256] ‖ salt[32:64])[0:16]` (`storage_encryption.cpp:21-73, 92-107`). The key is the account's local key (`storage/storage_account.cpp:1879-1887`).

Opening for write or append takes an **exclusive file lock**; failing to get it → `LockFailed` (`storage_encrypted_file.cpp:90-106`).

---

## 3. Corruption and startup recovery

The general rule: `ReadFile` returns false for a missing file **or** any bad magic, version or MD5. Callers treat that as "file absent". For the `TDF$` format nothing is repaired; the file is rebuilt from defaults or from the server.

| What is bad | What happens | Cite |
|---|---|---|
| `settings` missing | Try legacy pre-1.x files, then mark it for rewrite | `storage/localstorage.cpp:369-378` |
| `settings` corrupt (bad stream, salt, decrypt or block) | `writeSettings()` writes fresh defaults; prior settings are lost | `storage/localstorage.cpp:383-409` |
| `key_data` missing | `Empty` → try a legacy single-account `map` → if that fails too, make a new local key and an empty account 0 → **logged out** | `storage/storage_domain.cpp:497-498, 346-352, 364-382`; `storage/storage_account.cpp:215-224` |
| `key_data` parse error, or the accounts info cannot be decrypted with no passcode wrap | `Failed` → `startFromScratch()`: erase tgw storage and the wallet keyring, new key, account 0 → **logged out** | `storage/storage_domain.cpp:505-506, 616-626, 341-344, 829-841` |
| Local-key wrap will not decrypt, or a passcode wrap still exists | `IncorrectPasscode` → passcode prompt. Corruption here looks like a wrong passcode, and **the file is not touched**, so a retry is possible | `storage/storage_domain.cpp:554-599, 609-623` |
| Bad account count, or no account readable | `Failed` → start from scratch | `storage/storage_domain.cpp:628-670` |
| `map` unreadable or undecryptable | `readMapWith` → `Failed`. **The return value is ignored** in `Account::start`, so `readMtpData` (called only on success, `:612`) never runs → no `_sessionUserId` → no session is created → **login screen**. `clearLegacyFiles()` then deletes every account file not listed in the (now empty) map | `storage/storage_account.cpp:226-233, 315-356, 242-313`; `main/main_account.cpp:492-500` |
| MTP auth file (`<hex>s`) unreadable | Fall back to old-format MTP data, then rewrite. In practice the auth is lost → logged out. A bad block inside → rewrite with what was read | `storage/storage_account.cpp:1214-1240` |
| `configs` unreadable | `nullptr` → use the built-in production config | `storage/storage_account.cpp:1254-1260`; `main/main_account.cpp:79-84` |
| A draft file unreadable | Delete it (`ClearKey`), drop it from the map, clear cursors. The cloud draft can come back from the server | `storage/storage_account.cpp:1609-1615` |
| `tgw/index` unreadable | Remove the whole `tgw/` folder | `tgw/tgw_storage_disk.cpp:136-140` |
| A tgw record unreadable | Return an empty area and log | `tgw/tgw_storage_disk.cpp:163-169` |
| File written by a newer app version | Rejected as unreadable (`version too big`) | `storage_file_utilities.cpp:816-822` |
| Leftover temp files or unknown file names in the account folder | Garbage-collected asynchronously in chunks of 10 000 | `lib_storage/storage/storage_clear_legacy.cpp:13-50`; good-names list at `storage/storage_account.cpp:252-313` |
| Write fails (disk full and similar) | Logged ("Storage Error: …"). Async callers are not told; only `writeSync` returns false | `storage_file_utilities.cpp:182-247, 705-730` |

Cache DB recovery is covered in section 4.

---

## 4. The cache databases (`cache`, `media_cache`)

**Purpose.** A content-addressed blob store for **downloaded media** (`Storage::Cache::Key{high,low}` derived from the file location). It is never used for messages.

- Tags: `kImageCacheTag`=1, sticker=2, voice=3, round video=4, animation=5 (`data/data_types.h:61-65`). The Settings → Data and Storage screen shows usage per tag and lets the user clear it (`settings/sections/settings_local_storage.cpp:62-71, 1885-1916`).
- Writers include file download (`storage/file_download.cpp:477`), documents (`data/data_document.cpp:752`), and uploads that seed the cache with your own sent files (`storage/file_upload.cpp:347`). The big-file cache holds streaming parts and lottie/emoji frames (see section 1).
- Max blob size: `kMaxFileInMemory` = 10 MiB (`storage/file_download.h:30`; `storage/storage_account.cpp:1900, 1936`). Bigger downloads go to the user's Downloads folder and are remembered through the `locations` map.

**On-disk structure** (`lib_storage/storage/cache/storage_cache_database_object.cpp`, `storage_cache_types.*`):
- `<base>/version` holds the current integer version (`storage_cache_types.cpp:55-86`). The live data is under `<base>/<version>/` (`database_object.cpp:165-167`).
- `<version>/binlog` is an append-only encrypted log of fixed-size records:
  - `Store`/`StoreWithTime`: tag, 3-byte size, 7-byte place id, **XXH32 checksum**, key, time
  - `MultiStore`
  - `MultiRemove`
  - `MultiAccess` (batched access times)
  - Definitions at `storage_cache_types.h:126-230`
  - The header has a format number and a "track time" flag (`binlog_reader.cpp:32-47`)
- Each value lives in its own `TDEF` file at `<version>/<2 hex>/<12 hex>` (`PlaceFromId`, `database_object.cpp:34-53`).
- `put()` order: write the value file and flush, **then** append the binlog record and flush, **then** delete the old place (`database_object.cpp:761-801, 834-880`). A crash between the two steps leaves at worst an orphan value file, never an index entry pointing at missing data.

**Limits and defaults** (`storage_cache_types.h:73-91`):
- `totalSizeLimit` = **1 GiB**, `totalTimeLimit` = **31 days**. These are per DB and can be changed by the user; they are persisted as `dbiCacheSettings` (`storage/storage_account.cpp:1110, 1904-1923`).
- `maxBundledRecords` = 16 384
- `writeBundleDelay` = 15 min (access-time and remove records are batched)
- `pruneTimeout` = 5 s; `maxPruneCheckTimeout` = 1 h; `staleRemoveChunk` = 256
- `compactAfterExcess` = 8 MiB; `compactChunkSize` = 16 384
- `clearOnWrongKey` = false by default, but **true for both Telegram DBs** (`storage/storage_account.cpp:1897, 1933`)

**Eviction:**
- **Time.** Entries whose estimated last-use time is older than `now − totalTimeLimit` become stale (`collectTimeStale`, `database_object.cpp:409-433`; `pruneBeforeTime` `:292-297`).
- **Size.** If the total size exceeds the limit, the least-recently-used entries are picked until the excess is covered (`collectSizeStale`, `:435-480`).
- Pruning is delayed and timer-driven (`startDelayedPruning`/`prune`, `:299-352`). Stale entries are removed in chunks (`:354-407`).
- `clearByTag` marks every entry with that tag as stale (`:1278-1289`).
- `clear()` moves to a fresh version folder, and the **cleaner** deletes every other version folder (`:1260-1276`; `storage_cache_cleaner.cpp:59-85`).

**Compaction.**
- Starts when superseded and removed record bytes exceed 8 MiB (`checkCompactor`, `:1234-1258`).
- The compactor rewrites the live records into `binlog-ready`, then that file is `File::Move`d over `binlog` (`compactorDone`, `:680-721`).
- A leftover `binlog-ready` found at open is promoted (`:197-201`).
- On failure: delete `binlog-ready` and back off exponentially, up to 24 h (`:27, 723-731`).

**Corruption and recovery:**
- **Wrong key or bad header checksum on `binlog`.** With `clearOnWrongKey` → `openNewBinlog` with a new version (the cache is effectively wiped) (`:137-163`). A bad or failed header also → new binlog (`:206-211, 142`).
- **Corrupt or truncated binlog tail.** The reader stops at the first invalid record and seeks back to the end of the last good record, so later appends overwrite the bad tail (`binlog_reader.cpp:80-106`). The cache keeps everything before that point.
- **Value file missing, wrong length or XXH32 mismatch on `get`.** The entry is removed and an empty value is returned, so the caller downloads it again from the server (`database_object.cpp:963-984, 1005-1025`).
- **Another process holds the lock.** `LockFailed` error (`:143-144`; `storage_encrypted_file.cpp:90-106`).

---

## Binary evidence (`strings.txt` of `/Applications/Telegram.app`, universal binary, so most hits appear twice: x86_64 + arm64)

Caveats:
- Function and class names are stripped. They show up only through RTTI/typeinfo, assert strings or `Unexpected(...)` messages.
- `u"..."_q` literals are UTF-16, so `strings` (ASCII) does not show them. This explains why `wallet_keyring_`, `usertag`, `tdata/tdld/`, `tgw/`, `shortcuts-default.json` and `binlog-ready` are missing even though they are in the code.

**Present:**
- Compiled-in source paths (build root `/Users/preston/Telegram/tdesktop/`):
  - `SourceFiles/storage/details/storage_file_utilities.cpp`
  - `storage/storage_account.cpp`
  - `storage/storage_domain.cpp`
  - `storage/localstorage.cpp`
  - `tgw/tgw_storage_disk.cpp`
  - `history/history.cpp`
  - `data/data_session.cpp`
  - `lib_storage/storage/storage_encrypted_file.cpp`
  - `storage_encryption.cpp`
  - `cache/storage_cache_database_object.cpp`
  - `cache/storage_cache_binlog_reader.cpp/.h`
  - `cache/storage_cache_compactor.cpp`
  - `storage_databases.cpp`
  - `storage_clear_legacy*.cpp`
- Magic values: `TDF$` (3 hits), `TDEF` (2, right next to the `storage_encrypted_file.cpp` asserts).
- `WriteManager`: yes, as RTTI `…object_async_data<thread_policy, Storage::details::WriteManager>`.
- `CompactorObject`: yes, as RTTI `Storage::Cache::details::CompactorObject`.
- `DatabaseObject`: yes, 46 hits, including `Unexpected: Result in DatabaseObject::put.` / `::get.`.
- Cache asserts: `"_binlogExcessLength >= 0"`, `"value.bytes.size() <= _settings.maxDataSize"`, `"!_settings.totalSizeLimit || _settings.totalSizeLimit > _settings.maxDataSize"`, `"(data.size() % kBlockSize) == 0"`, `"_data.size() == kSize || _data.size() == kSize_v2"`.
- Write and read path log strings: `Storage Error: Could not write '%1': %2.`, `Could not commit '%1'`, `Could not rename '%1' to '%2' (%3), removing.`, `Could not open '%1' for writing`, `App Info: bad magic`, `version too big`, `bad file '%1', signature did not match`, `bad decrypt key, data not decrypted - incorrect password?`, `bad decrypted part size`.
- `QSaveFile` (18 hits).
- File names next to the `storage_account.cpp` path: `temp_`, `map0`, `map1`, `maps`, `configs`, `cache`, `media_cache`.
- Map log strings: `App Info: reading map...`, `App Error: could not decrypt map.`, `unknown key type in encrypted map`, `Map read time: %1`, `App Info: reading encrypted mtp data...`.
- Domain: `App Info: reading accounts info...`, `App Error: could not decrypt info.`, `bad accounts count`, `no accounts read`, `the app lock is on, a passcode is needed.`, `could not write the accounts key file.`, `bad key data trailer magic`.
- `could not decrypt settings from settings file`.
- KDF: `ARGON2ID`, `App Error: Argon2id derivation failed.`, `App Error: Scrypt derivation failed.`, `EVP_PBE_scrypt_ex`, `AES_set_encrypt_key`.
- tgw: `Tgw Error: Could not read the widget storage index.`, `Could not read a widget storage record.`, `Tgw dropped a widget storage record over the quota.`.
- `Storage Error: Could not remove a folder.`

**Absent:**
- `sqlite`, `SQLite format 3`, `sqlite3_open` and `sqlite3_prepare`: **0 hits** (case-insensitive).
- `otool -L` shows no libsqlite3, and the bundle has no `*sqlite*` file.
- These names are not in the strings because symbols are stripped or the functions are inlined: `FileWriteDescriptor`, `ReadEncryptedFile`, `EncryptedDescriptor`, `readMapWith`, `startModern`, `writeKeyData`, `StorageDisk`, `BinlogWrapper`, `RenameWithOverwrite`, `FlushFileData`, `XXH32`, `PKCS5_PBKDF2_HMAC`, `CRYPTO_ctr128_encrypt`. Their log and assert strings listed above are present, which confirms the code paths are compiled in.
