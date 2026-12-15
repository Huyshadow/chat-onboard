# Telegram clients: how reaction / sticker / custom-emoji files are downloaded, retried, cached and cleaned up

Versions read (2026-12-13):
- tdesktop: local clone `/Users/lap15231/Desktop/Onboarding_Project/tdesktop-v7.4.4` (parent repo HEAD bf4f714036f2, v7.4.4 per task). Paths below are `Telegram/SourceFiles/...`, cited as `file:line` in that clone.
- lib_storage: `desktop-app/lib_storage` master @ `159bddb3ccea6a9008b3fc837df7a4ddbe12cc71` (8 Dec 2026), shallow clone. Link base: https://github.com/desktop-app/lib_storage/blob/159bddb3ccea6a9008b3fc837df7a4ddbe12cc71/storage/cache/
  CAVEAT: lib_storage is a submodule. I read master, not the exact submodule pin of v7.4.4. Defaults rarely change but this is unconfirmed for the pin.
- Web K (tweb): `morethanwords/tweb` master @ `a332a1f60d7dcf166179f8b04fa07c216629d7db` (pushed 12 Dec 2026). Link base: https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/
- Web A (telegram-tt): `Ajaxy/telegram-tt` master @ `37a8b9bbb9e62ca712076eb5a40799ebfd5405e9` (pushed 11 Dec 2026). Link base: https://github.com/Ajaxy/telegram-tt/blob/37a8b9bbb9e62ca712076eb5a40799ebfd5405e9/
- Android: `DrKLO/Telegram` master @ `4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7` (8 Dec 2026). Link base: https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/
- Docs: core.telegram.org (fetched 13 Dec 2026). WebFetch summaries are model-condensed; quotes are from that tool's extraction, not byte-verified.

Local tdesktop paths are cited as `file:line`; no URL exists for them. Remote links carry `#L` ranges where I have them.

---

## 1. Normal download of a reaction / sticker / custom-emoji file

### Takeaway
Every client does the same thing: look in a local cache by document id, on a miss call `upload.getFile` in parts (1 MB-aligned chunks), then write the finished bytes to the cache. tdesktop puts the downloaded bytes in the main `cache()` DB tagged `Sticker`. The second DB, `cacheBigFile()`, holds only derived render caches (lottie frames, custom-emoji frames, video preload), not the downloaded files. Web K preloads the first 7 reactions with a 1 s gap.

### Cited Findings
- tdesktop: `FileLoader::tryLoadLocal` runs first. It reads the cache key from `session->data().cache()` (not the big-file DB). Source: `storage/file_download.cpp:277-335` (`loadLocal` get at :295).
- tdesktop: after a network download the bytes are written with `data().cache().put(cacheKey(), TaggedValue(bytes, _cacheTag))`, but only if `_data.size() <= kMaxFileInMemory`, which is 10 MB. A short file is stored with the prefix `partial:`. Source: `storage/file_download.cpp:465-485`; `storage/file_download.h:30`.
- tdesktop: the cache tag is chosen by document type. Sticker documents get `kStickerCacheTag` (0x02), then voice, video message, animation (0x05), wallpaper image (0x01); anything else gets 0. Reaction effects, being sticker documents, land in tag 0x02. Source: `data/data_document.cpp:1848-1862`; `data/data_types.h:61-65`.
- tdesktop: the cache key is `Data::DocumentCacheKey(_dc, id)` (or a URL or web-location key). Source: `data/data_document.cpp:1838-1846`.
- tdesktop: a document of a given id is the same on every account and every chat, so the cache is per account DB but dedupes per document id. Source: the same `cacheKey()` above. This is my inference.
- tdesktop: `cacheBigFile()` is used for derived render data only.
  - Lottie frame caches: `chat_helpers/stickers_lottie.cpp:59-66`. These are skipped above 512x512 area (`kDontCacheLottieAfterArea`, :32).
  - Emoji-pack effects: `chat_helpers/stickers_emoji_pack.cpp:288-296`.
  - Custom-emoji frame caches: `data/stickers/data_custom_emoji.cpp:321, 387`. Values larger than 10 MB are dropped with a LOG.
  - Video preload: `data/data_media_preload.cpp:103, 140`.
- tdesktop: those derived keys are built from `bigFileBaseCacheKey()` plus a shift. Source: `ui/image/image_location.cpp:505-515`.
- tdesktop: `Data::Session` opens both DBs at construction from `Core::App().databases().get(path, settings)`. The paths are `<db>/cache` and `<db>/media_cache`. Source: `data/data_session.cpp:315-320`; `storage/storage_account.cpp:1889-1937`.
- Protocol: `upload.getFile` takes offset/limit. In non-precise mode both must be divisible by 4 KB and 1 MB must be divisible by limit. Each request must stay inside one 1 MB chunk. Clients should cap parallelism by `small_queue`/`large_queue` app config (files below/above 20 MB). Source: [core.telegram.org/api/files](https://core.telegram.org/api/files).
- Protocol: the docs recommend verifying per-part hashes via `upload.getFileHashes` and doing big transfers on separate sessions/connections. The page gives no caching guidance for downloads. Source: [core.telegram.org/api/files](https://core.telegram.org/api/files).
- Web K: files are fetched through `apiFileManager.requestFilePart` → `upload.getFile` with `fileDownload: true` and an optional `floodMaxTimeout`. Source: [src/lib/appManagers/apiFileManager.ts#L435-L470](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/appManagers/apiFileManager.ts#L435-L470).
- Web K: the download first reads `cacheStorage.getFile(cacheFileName)` and goes to the network only if that fails. After a full download it saves to Cache Storage when size <= `MAX_FILE_SAVE_SIZE` (20 MB). Source: [apiFileManager.ts#L727-L830](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/appManagers/apiFileManager.ts#L727-L830) and [#L976](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/appManagers/apiFileManager.ts#L976); [constants.ts#L18](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/appManagers/constants.ts#L18).
- Web K reaction preload: after `user_auth` it waits 7.5 s, calls `getAvailableReactions()`, then for the first 7 reactions downloads 4 files each (`around_animation`, `static_icon`, `appear_animation`, `center_icon`) in parallel, followed by `pause(1000)` before the next reaction. Each file failure is swallowed with `.catch(noop)`. Source: [src/lib/appManagers/appReactionsManager.ts#L110-L140](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/appManagers/appReactionsManager.ts#L110-L140).
- Web K: `getAvailableReactions()` is called with `hash: 0` and memoised in memory (`this.availableReactions`). Source: [appReactionsManager.ts#L194-L224](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/appManagers/appReactionsManager.ts#L194-L224).
- Web A: `mediaLoader.fetchFromCacheOrRemote` checks an in-memory map, then Cache Storage `tt-media`, then `callApi('downloadMedia')`. Source: [src/util/mediaLoader.ts#L180-L243](https://github.com/Ajaxy/telegram-tt/blob/37a8b9bbb9e62ca712076eb5a40799ebfd5405e9/src/util/mediaLoader.ts#L180-L243).
- Web A: the result is saved with `cacheApi.save` fire-and-forget (`void`). Progressive media is never cached. BlobUrl media is cached only if `size <= MEDIA_CACHE_MAX_BYTES`, which is 512 KB. Source: [src/api/gramjs/methods/media.ts#L40-L66](https://github.com/Ajaxy/telegram-tt/blob/37a8b9bbb9e62ca712076eb5a40799ebfd5405e9/src/api/gramjs/methods/media.ts#L40-L66); [src/config.ts#L58-L64](https://github.com/Ajaxy/telegram-tt/blob/37a8b9bbb9e62ca712076eb5a40799ebfd5405e9/src/config.ts#L58-L64).
- Android: `FileLoader` creates a `FileLoadOperation`. Documents (stickers included) go into the `MEDIA_DIR_DOCUMENT` slot unless voice or video. Operations go into queues keyed by DC and by size (`> 20 MB` → large queue). Source: [messenger/FileLoader.java#L870-L925](https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/src/main/java/org/telegram/messenger/FileLoader.java#L870-L925).

### Inferences
- Our spec should separate "downloaded asset bytes" from "derived render caches". Telegram Desktop does, with two DBs, different eviction budgets and different lifetimes.
- Web K's "7 reactions x 4 files, 1 s between reactions" is the only explicit pacing of a reaction preload I found. Web A and tdesktop do not pace it.

### Gaps
- I did not read how Android decides which directory stickers physically live in (`getDirectory` fallback to the cache dir). Unconfirmed.
- Not checked: Android/iOS reaction preload code paths.

---

## 2. Unknown reaction / custom-emoji id lookup

### Takeaway
All three clients batch the missing ids and fetch the documents in one request (100 per request on tdesktop and Web A). For failures, tdesktop logs and does not retry (already established). Web A re-queues only when a component asks for the id again. The docs for `messages.getCustomEmojiDocuments` say nothing about unknown ids.

### Cited Findings
- Web A: `ensureCustomEmoji(id)` records a "rendered" id, skips if the global state already has the document, otherwise adds it to `LOAD_QUEUE`. A trailing throttle of 200 ms (`THROTTLE`) flushes up to `LIMIT_PER_REQUEST = 100` ids per `loadCustomEmojis` action and re-schedules itself while the queue is non-empty. Source: [src/util/emoji/ensureCustomEmoji.ts#L1-L50](https://github.com/Ajaxy/telegram-tt/blob/37a8b9bbb9e62ca712076eb5a40799ebfd5405e9/src/util/emoji/ensureCustomEmoji.ts#L1-L50).
- Web A: `loadCustomEmojis` queue entries are removed before the call (`LOAD_QUEUE = new Set(otherQueue)`), so a failed batch is not retried by this module. Re-adding needs another `ensureCustomEmoji` call from a re-render (my reading of the same file). I did not read the action body.
- Docs: `messages.getCustomEmojiDocuments` takes `document_id` (ids from `messageEntityCustomEmoji`) and returns documents with `documentAttributeCustomEmoji`. The fetched page states nothing about unknown ids, limits, errors or caching. Source: [core.telegram.org/method/messages.getCustomEmojiDocuments](https://core.telegram.org/method/messages.getCustomEmojiDocuments).
- Docs: file references for stickers, available reactions and effects come from `fileSourceStickerSet`, `fileSourceAvailableReactions`, `fileSourceAvailableEffects`. The refresh methods are on a sub-page I could not read. Source: [core.telegram.org/api/file-references](https://core.telegram.org/api/file-references).
- Web K: `getAvailableReactions` is memoised in memory with `hash: 0`, so there is no hash-based refresh in that code. Source: [appReactionsManager.ts#L194-L224](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/appManagers/appReactionsManager.ts#L194-L224). The `tdesktop` hash refresh every 1 h is already established.
- Web K: on a `FILE_REFERENCE_EXPIRED`/`_INVALID` error `apiFileManager` refreshes the reference with `putFreshReference` and retries once. Source: [apiFileManager.ts#L575-L610](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/appManagers/apiFileManager.ts#L575-L610).
- tdesktop: `normalPartFailed` handles code 400 with `FILE_REFERENCE_*` by `refreshFileReference(...)` and returns true, which re-requests. Anything else goes to `partFailed`. Source: `storage/download_manager_mtproto.cpp:929-946`.
- Android: `FileRefController.isFileRefError(error.text)` triggers `requestReference(requestInfo)`. Source: [FileLoadOperation.java#L2580-L2581](https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/src/main/java/org/telegram/messenger/FileLoadOperation.java#L2580-L2581), plus `#L2271-L2288`.
- Docs: file references can expire. Clients must keep the source (message, sticker set, etc.) of each reference so they can refetch. The docs say to re-run the original call after the refresh and rethrow `FILE_REFERENCE_EXPIRED` if no source remains. Clients may also refresh before the call. Source: [core.telegram.org/api/file-references](https://core.telegram.org/api/file-references).

### Inferences
- The id-to-document map is a separate concept from the byte cache. Telegram never guesses a document for an unknown id. It resolves via a server call, and failure leaves the UI without the emoji until the next trigger.
- Batching (about 100 ids, 200 ms throttle) is the common pattern. The batching constants are tdesktop (established) and Web A.

### Gaps
- The result for an id the server does not know (empty list versus error) is not documented on the method page. I found no client code that handles it specially.
- Web A `loadCustomEmojis` body (what happens on a failed batch) not read.
- Which method refreshes `fileSourceAvailableReactions` (docs sub-page not fetched).

---

## 3. Download failures and retries

### Takeaway
Retry policy varies sharply. Web K waits out a FLOOD_WAIT up to 60 s, otherwise throws. Web A retries the whole media fetch 5 times with 250 ms x 2^n backoff, and waits out any FLOOD_WAIT inside a download. Android lets the native layer retry up to 6 timeouts (10 if forced) and then reports RETRY_LIMIT. tdesktop has no cap on the wait and does not retry a non-transient failure until restart (established).

### Cited Findings
- tdesktop MTProto layer (already established): `code < 0 || >= 500`, FLOOD_WAIT, FLOOD_PREMIUM_WAIT and SLOWMODE_WAIT < 3 are re-queued. The 5xx delay doubles from 1 s and stays at 64 s (`secs = (it->second > 60) ? it->second : (it->second *= 2)`). Source: `mtproto/mtp_instance.cpp:1584-1625` (delay line :1612).
- tdesktop: NEW. A cap on FLOOD_WAIT was considered and disabled. The line `//			if (secs >= 60) return false;` is commented out right after `secs = m1.captured(1).toInt();`. So any N is honoured. Source: `mtproto/mtp_instance.cpp:1616-1618`. I grepped `kMaxFloodWait`/`MaxFloodWait` in `mtproto api storage data chat_helpers` and found nothing (the grep covered the whole SourceFiles tree).
- tdesktop: `IsFloodError` is used to treat flood errors as "default handled" (`IsDefaultHandledError`). Download tasks return false for these, so they are never converted to a download failure. Source: `mtproto/mtproto_response.h:42-50`; `storage/download_manager_mtproto.cpp:929-957`.
- tdesktop: `partFailed` → `cancelOnFail` → `cancel(FailureReason::OtherFailure)`. Established. Source: `storage/download_manager_mtproto.cpp:948-955`; `storage/file_download_mtproto.cpp:166-168`.
- tdesktop: `FileLoader::cancel` also closes and removes the partial file and clears `_data`. Source: `storage/file_download.cpp:347-361`.
- tdesktop: `FILE_MIGRATE` and CDN token errors have dedicated handling. `FILE_TOKEN_INVALID`/`REQUEST_TOKEN_INVALID` on CDN restarts the part without the CDN params. Source: `storage/download_manager_mtproto.cpp:958-980`.
- tdesktop: if a part is larger than `kDownloadPartSize` the task calls `cancelOnFail`. Source: `storage/download_manager_mtproto.cpp:919-927`.
- Web K FLOOD_WAIT: error code 420 without SLOWMODE: `waitTime = FLOOD_WAIT_N` (or any `_N_` in the type, default 1 s). If `waitTime > (options.floodMaxTimeout ?? 60)` and no `prepareTempMessageId`, it throws. Otherwise it pauses `waitTime` s and repeats. Source: [src/lib/appManagers/apiManager.ts#L1281-L1308](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/appManagers/apiManager.ts#L1281-L1308).
- Web K: on `FLOOD_PREMIUM_WAIT` it shows a `file_speed_limited` toast, rate-limited by `upload_premium_speedup_notify_period`. Source: the same range.
- Web K 5xx: `waitTime = min(60, waitTime * 1.5)` starting at 1 s, until `options.stopTime` (or forever, unless `noRetry`). `UNKNOWN` retries after 1 s. Source: [apiManager.ts#L1326-L1337](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/appManagers/apiManager.ts#L1326-L1337).
- Web K: FILE_MIGRATE_N re-invokes on the new DC. Source: [apiManager.ts#L1255-L1275](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/appManagers/apiManager.ts#L1255-L1275).
- Web K: a failed part calls `errorHandler`, which rejects the download deferred with the error and truncates the writer. No part-level retry exists apart from the above and file-reference refresh. Source: [apiFileManager.ts#L737-L750, #L774-L783, #L855, #L981 (errorHandler calls)](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/appManagers/apiFileManager.ts#L737-L783). Not stated by the code: whether the UI re-requests later.
- Web A (media level): `MAX_MEDIA_RETRIES = 5`, delay `250 * 2^n` ms (250, 500, 1 s, 2 s, 4 s). On failure after the 5th retry it throws `Failed to fetch media`. A `downloadMedia` call that returns nothing is treated as failure. Source: [mediaLoader.ts#L32, #L205-L221, #L293-L315, #L334-L337](https://github.com/Ajaxy/telegram-tt/blob/37a8b9bbb9e62ca712076eb5a40799ebfd5405e9/src/util/mediaLoader.ts#L180-L243).
- Web A (gramjs `downloadFile`): any `FloodWaitError` makes the part loop `sleep(err.seconds * 1000)` (cancellable) then `continue`. No cap. Premium flood fires a local update once. Source: [src/lib/gramjs/client/downloadFile.ts#L296-L320](https://github.com/Ajaxy/telegram-tt/blob/37a8b9bbb9e62ca712076eb5a40799ebfd5405e9/src/lib/gramjs/client/downloadFile.ts#L296-L320).
- Web A (gramjs `downloadFile`): download timeouts, `SESSION_REVOKED`, `CONNECTION_NOT_INITED` or a disconnected sender cause up to `SENDER_RETRIES = 5` failed attempts with `DISCONNECT_SLEEP = 1000` ms. Other errors throw. Source: [downloadFile.ts#L46-L54, #L320-L345](https://github.com/Ajaxy/telegram-tt/blob/37a8b9bbb9e62ca712076eb5a40799ebfd5405e9/src/lib/gramjs/client/downloadFile.ts#L320-L345).
- Web A (gramjs `invoke`): `floodSleepLimit` default 60 s. If `e.seconds <= floodSleepLimit` it sleeps then retries (`requestRetries` default 5); otherwise it rethrows. Server errors and `RPC_CALL_FAIL` sleep 2 s. Source: [TelegramClient.ts#L134-L141, #L1313-L1337](https://github.com/Ajaxy/telegram-tt/blob/37a8b9bbb9e62ca712076eb5a40799ebfd5405e9/src/lib/gramjs/client/TelegramClient.ts#L1313-L1337).
- Web A: one construction path in `client.ts` sets `requestRetries: 1` and `connectionRetries: 1` for a secondary client. I did not determine which client that is. Source: [src/api/gramjs/methods/client.ts#L244-L252](https://github.com/Ajaxy/telegram-tt/blob/37a8b9bbb9e62ca712076eb5a40799ebfd5405e9/src/api/gramjs/methods/client.ts#L244-L252).
- Android native layer: for 500/negative codes the request is delayed `min(serverFailureCount, 10)` seconds and retried (unbounded). For 420 FLOOD_WAIT / FLOOD_PREMIUM_WAIT it sets `minStartTime = now + waitTime` (no cap) and defaults to 2 s if unparsable. Source: [jni/tgnet/ConnectionsManager.cpp#L1241-L1302](https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/jni/tgnet/ConnectionsManager.cpp#L1241-L1302).
- Android native: download-connection requests count timeouts. At `retryCount >= 6` (10 with `RequestFlagForceDownload`) the request completes with error code -123 text `RETRY_LIMIT`, except when it failed by premium flood wait. Source: [ConnectionsManager.cpp#L2757-L2775](https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/jni/tgnet/ConnectionsManager.cpp#L2757-L2775).
- Android `FileLoadOperation` error switch: `LIMIT_INVALID` → fall back to 32 KB chunks and 4 parallel requests; `FILE_MIGRATE_N` → switch DC, restart from 0; `OFFSET_INVALID` → finish if aligned, else fail; `RETRY_LIMIT` → `onFail(false, 2)`; file-ref error → refresh reference; CDN `FILE_TOKEN_INVALID` → leave CDN; any other error → `onFail(false, 0)`. ENOSPC → `onFail(.., -1)`. Source: [FileLoadOperation.java#L2086-L2160, #L2570-L2590](https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/src/main/java/org/telegram/messenger/FileLoadOperation.java#L2086-L2160).
- Android: `onFail` sets state failed (or canceled for reason 1), calls `cleanup()` and notifies the delegate with the reason code. Source: [FileLoadOperation.java#L2167-L2190](https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/src/main/java/org/telegram/messenger/FileLoadOperation.java#L2167-L2190).
- Docs: `FLOOD_WAIT_X` = wait X seconds, with no maximum stated. `FLOOD_PREMIUM_WAIT_X`: download speed is limited for non-Premium accounts and "the query must be automatically repeated by the client after X seconds". The modal offering Premium should show only if the file is visible and at most every `upload_premium_speedup_notify_period`. Source: [core.telegram.org/api/files](https://core.telegram.org/api/files); [core.telegram.org/api/errors](https://core.telegram.org/api/errors).
- Docs: 500 INTERNAL has no stated retry guidance. Unknown codes "may be considered the same as a 500". FILE_MIGRATE_X is a 303 that means resend to DC X. Source: [core.telegram.org/api/errors](https://core.telegram.org/api/errors).

### Inferences
- Only Web K and Web A cap the FLOOD_WAIT (both 60 s), and only for non-download requests in Web A. All native clients (tdesktop, Android) honour any N. The docs impose no cap.
- Web A has the only explicit exponential-with-cap client-level retry for media (5 tries, 250 ms start). Web K has none at part level.
- No client adds jitter (tdesktop established; Android and Web K delays are deterministic in the code I read).
- tdesktop's "no auto retry until restart after a permanent 4xx" matches Web K (rejects, the UI decides) more than Web A (retry 5 times).

### Gaps
- The `FileLoadOperation` retry of `delayedRequestInfos` after an HTTP-level failure was not traced end to end.
- Whether Web K's UI re-requests a rejected sticker on the next render is unconfirmed (I read only the download manager).
- Which Web A client uses `requestRetries: 1` is unconfirmed.

---

## 4. Cached file missing on disk (or corrupt)

### Takeaway
tdesktop treats a missing, unreadable or checksum-failing cache entry as a miss, drops the index entry and re-downloads (`localLoaded` with empty data → `NotFound` → `start()`). Browser clients treat a missing Cache Storage entry as a miss as well, with a 15 s timeout guard in Web K.

### Cited Findings
- lib_storage `get`: if the key is absent it returns an empty value. If the entry file reads empty, or the checksum differs from the stored one, it calls `remove(key)` and returns an empty `TaggedValue`. On success it calls `recordEntryAccess`. Source: [storage_cache_database_object.cpp#L963-L985](https://github.com/desktop-app/lib_storage/blob/159bddb3ccea6a9008b3fc837df7a4ddbe12cc71/storage/cache/storage_cache_database_object.cpp#L963-L985).
- lib_storage `readValueData`: returns empty if the data file fails to open, has a wrong key, or its read length differs from the stored size. Source: [storage_cache_database_object.cpp#L1005-L1025](https://github.com/desktop-app/lib_storage/blob/159bddb3ccea6a9008b3fc837df7a4ddbe12cc71/storage/cache/storage_cache_database_object.cpp#L1005-L1025).
- tdesktop: `localLoaded` with `result.data.isEmpty()` sets `LocalStatus::NotFound` and calls `start()`, which goes to the network (`LoadFromCloudOrLocal`) or cancels (`LoadFromLocalOnly`). Source: `storage/file_download.cpp:220-260`.
- tdesktop: a `partial:`-prefixed entry smaller than `_loadSize` is also NotFound and restarts with `startLoadingWithPartial`. Source: `storage/file_download.cpp:230-238`.
- tdesktop: images read from the cache are decoded off-thread (`Images::Read`). If decoding fails, `done(value, {}, {})` is still called with the raw bytes, so a corrupt image is not retried here. Source: `storage/file_download.cpp:295-312`. (My reading; whether the later paint path re-downloads is not traced.)
- Web K: `cacheStorage.get` calls `cache.match` under `timeoutOperation` (default 15 s). A missing response returns `undefined`, and `apiFileManager` then goes to `upload.getFile` (the `.catch` after `getFile(cacheFileName)`). If `caches.open` returns nothing, `useStorage` becomes false and later ops reject with `STORAGE_OFFLINE`. Source: [src/lib/files/cacheStorage.ts#L55, #L229-L247, #L300-L338](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/files/cacheStorage.ts#L229-L247); [apiFileManager.ts#L824-L856](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/appManagers/apiFileManager.ts#L824-L856).
- Web A: `cacheApi.fetch` returns `undefined` when `cache.match` finds nothing, then `fetchFromCacheOrRemote` downloads. Source: [src/util/cacheApi.ts#L85-L112](https://github.com/Ajaxy/telegram-tt/blob/37a8b9bbb9e62ca712076eb5a40799ebfd5405e9/src/util/cacheApi.ts#L85-L112).
- Android: for a file expected in the media dirs the loader checks the cache/final file path and resumes or restarts the load from a temp file. I only confirmed the retry-on-rename path (3 rename tries, then `onFail`): [FileLoadOperation.java#L1683-L1719](https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/src/main/java/org/telegram/messenger/FileLoadOperation.java#L1683-L1719). Android keeps a `FilePathDatabase` (id → path) in `FileLoader.setLocalPathTo` ([FileLoader.java#L120-L160](https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/src/main/java/org/telegram/messenger/FileLoader.java#L120-L160)).

### Inferences
- "Index says present, bytes gone" is self-healing in tdesktop: the same `get` path that detects the problem also deletes the index record, so the next lookup is clean.
- Web caches hold bytes in browser Cache Storage, which the browser may evict. They always fall back to network. Neither tweb nor tt has a manifest to go out of sync with.

### Gaps
- Android path when a path-DB row points to a deleted file (does it re-download? likely, unconfirmed).
- tdesktop: documents saved to the user's download folder (not stickers) are checked via `Core::FileLocation`. Not traced and not relevant to reactions.

---

## 5. Sign-out while downloading

### Takeaway
tdesktop on logout destroys the session first (which cancels every in-flight loader and request), then wipes both cache DBs and the account files. So nothing keeps downloading and the cache does not survive. Web K and Web A also delete their Cache Storages on logout.

### Cited Findings
- tdesktop logout order: `Account::logOut()` → `_mtp->logout(...)` → `loggedOut()`, which runs `destroySession(LoggedOut)`, then `Tgw::EraseStorage`, then `local().reset()`. Source: `main/main_account.cpp:531-562`.
- tdesktop: `destroySession(LoggedOut)` sets `_sessionValue = nullptr` (destroys `Main::Session`), and `Session::finishLogout()` runs `data().clear(); data().clearLocalStorage();` (`finishLogout` is called on the session before `_session = nullptr`). Source: `main/main_account.cpp:205-225`; `main/main_session.cpp:326-331`.
- tdesktop NEW and key: `Data::Session::clearLocalStorage()` does `_cache->close(); _cache->clear(); _bigFileCache->close(); _bigFileCache->clear();`. So both the main DB (`cache`) and `media_cache` are wiped on logout. Source: `data/data_session.cpp:6136-6141`.
- lib_storage `clear()`: closes the DB, writes a new version number, re-opens an empty DB and starts a `Cleaner` which `removeRecursively()`s the old version directories in the background. Source: [storage_cache_database_object.cpp#L1260-L1276](https://github.com/desktop-app/lib_storage/blob/159bddb3ccea6a9008b3fc837df7a4ddbe12cc71/storage/cache/storage_cache_database_object.cpp#L1260-L1276); [storage_cache_cleaner.cpp#L53-L95](https://github.com/desktop-app/lib_storage/blob/159bddb3ccea6a9008b3fc837df7a4ddbe12cc71/storage/cache/storage_cache_cleaner.cpp#L53-L95).
- tdesktop corrects the earlier open question: `Storage::Account::reset()` itself deletes only account key files (via `collectGoodNames`, keeps `map0/map1/maps/configs`), the legacy temp dir, webview storage and `_tempPath`. It does not touch `cache/` or `media_cache/`. The media cache wipe comes from `finishLogout()` above, not from `reset()`. It also resets the cache limits to defaults (`_cacheTotalSizeLimit` etc.). Source: `storage/storage_account.cpp:819-896` (limit reset :855-858; background delete :872-895).
- tdesktop: the cancellation chain is `Data::Session::clear()` → `_documents.clear()` (:599) → `~DocumentData` → `destroyLoader()` (data_document.cpp:343-347, :1080-1088) → `~mtpFileLoader` → `cancel()` if not `_finished` (file_download_mtproto.cpp:116-120) → `cancelHook()` → `cancelAllRequests()` (:200-202; download_manager_mtproto.cpp:883-888). Then `~Main::Session` destroys `_downloader` (`~DownloadManagerMtproto` calls `killSessions()`, download_manager_mtproto.cpp:134-136). Member order in `Main::Session` ("`_data` depends on `_downloader`") makes `_data` die before `_downloader` (main_session.h:325-335).
- tdesktop: `DocumentData::destroyLoader` calls `loader->cancel()` only when the document's `DownloadCancelled` flag is set. Otherwise it just drops the unique_ptr, which is still cancelled by `~mtpFileLoader` if unfinished. Source: `data/data_document.cpp:1080-1088`. In both cases the result is the same, but the partial-file removal in `FileLoader::cancel` (:347-361) happens only through the destructor path.
- tdesktop: `DocumentMedia` can outlive the session by design (`keepAlive` comments). `DocumentMedia` owns bytes, not the loader. Source: `data/data_session.cpp:605-615`.
- tdesktop: `Databases::destroy` closes the DB and waits for the cleaner before dropping it from the map, so a quick re-login with the same path reuses the pending object. Source: [storage_databases.cpp#L58-L101](https://github.com/desktop-app/lib_storage/blob/159bddb3ccea6a9008b3fc837df7a4ddbe12cc71/storage/storage_databases.cpp#L58-L101).
- tdesktop: when `_mtp` is null (forgotten passcode) it logs out without a server call. Source: `main/main_account.cpp:531-546`.
- Web K: single-account wipe and all-accounts wipe both call `CacheStorageController.deleteAllStorages()`, which deletes every cache storage name (`cachedAssets`, `cachedBackgrounds`, `cachedChatBackgrounds`, `cachedFiles`, `cachedStreamChunks`, `cachedHlsQualityFiles`, `cachedHlsStreamChunks`). Source: [apiManager.ts#L650-L668, #L750-L765](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/appManagers/apiManager.ts#L650-L668); [cacheStorage.ts#L29-L53, #L360-L368](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/files/cacheStorage.ts#L360-L368).
- Web K: in-flight downloads on logout are tied to `checkCancel`/deferred rejection with `DOWNLOAD_CANCELED`. I did not trace the cancel on logout. The logout path dispatches `logging_out` and closes IDB (`IDB.closeDatabases()`). Source: [apiManager.ts#L763-L765](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/appManagers/apiManager.ts#L763-L765).
- Web A: `clearMemoryCache()` bumps `memoryCacheGeneration`, cancels all in-flight `cancellableCallbacks` and clears maps. Anything finishing afterwards throws `MEDIA_REQUEST_CANCELED` (`ensureCurrentMemoryCacheGeneration`) and revokes its blob URL. Source: [mediaLoader.ts#L40, #L117-L130, #L211-L243](https://github.com/Ajaxy/telegram-tt/blob/37a8b9bbb9e62ca712076eb5a40799ebfd5405e9/src/util/mediaLoader.ts#L117-L130).
- Web A: Cache Storage names are scoped per account slot (`getAccountScopedCacheName`) with `clear`, `clearShared`, `clearAccountScopes`. Source: [src/util/cacheApi.ts#L187-L215](https://github.com/Ajaxy/telegram-tt/blob/37a8b9bbb9e62ca712076eb5a40799ebfd5405e9/src/util/cacheApi.ts#L187-L215). The exact logout call site was not read (search hits: `settingsActions.ts`, `wallpaper/storage.ts`).
- Web A: `media.ts` saves with `void cacheApi.save(...)` after a download. A download that completes after logout could therefore still write the cache unless the generation check fires earlier. The check is in `fetchFromCacheOrRemote`, not in `media.ts`. Source: [media.ts#L52-L58](https://github.com/Ajaxy/telegram-tt/blob/37a8b9bbb9e62ca712076eb5a40799ebfd5405e9/src/api/gramjs/methods/media.ts#L40-L66). This is my reading and a possible race in Web A.
- Android: not researched for logout cleanup.

### Inferences
- tdesktop order is "cancel network, then wipe disk", and the wipe is queued asynchronously, so a stray write after `clear()` would go into the new, empty version. The code design avoids that by destroying the data session first.
- For our spec: on sign-out, loaders are destroyed with the session (no separate "pause" state) and the byte cache is account-scoped and erased. A shared (cross-account) cache would need an explicit policy. Telegram Desktop has none (each account has its own `cache`/`media_cache` dirs).

### Gaps
- Android logout cleanup of `FileLoader` operations and cache dirs (not read).
- Web A logout call site and whether Web A cancels in-flight `downloadMedia` calls at logout.
- Web K per-account logout when other accounts exist: `deleteAllStorages` appears in both logout variants I read, so the `cachedFiles` store looks shared between accounts. Not confirmed which variant runs for a single slot.
- tdesktop: whether a `Cleaner` still running at app exit finishes on next start (`waitForCleaner` exists, not traced).

---

## 6. Cache cleanup / eviction

### Takeaway
tdesktop: two separate Cache::Database instances per account (`cache` for downloaded media, `media_cache` for derived render data), each with default limits of 1 GiB total and 31 days since last use. Eviction is time-based first, then oldest-use-first by size, with an access time updated lazily on read. Per-category clear is by tag. Web A: a 5-day TTL on last access, cleaned hourly. Web K: no automatic eviction found. Android: keep-media rules by chat type plus an optional size limit, and a separate 1-day cleanup of the animated-sticker frame cache.

### Cited Findings
tdesktop / lib_storage
- Defaults: `Settings::totalSizeLimit = 1024*1024*1024` (1 GiB), `totalTimeLimit = 31*24*60*60` (one month), `maxDataSize = kDataSizeLimit-1` (about 16 MiB, 3-byte size field), `writeBundleDelay = 15 min`, `pruneTimeout = 5 s`, `maxPruneCheckTimeout = 1 h`, `staleRemoveChunk = 256`, `trackEstimatedTime = true`. Source: [storage_cache_types.h#L73-L90](https://github.com/desktop-app/lib_storage/blob/159bddb3ccea6a9008b3fc837df7a4ddbe12cc71/storage/cache/storage_cache_types.h#L73-L90).
- tdesktop overrides: both DBs start from `Database::Settings()` defaults for size and time (1 GiB / 31 days), set `clearOnWrongKey = true` and `maxDataSize = kMaxFileInMemory` (10 MiB). Source: `storage/storage_account.cpp:184-187, 1895-1902, 1931-1938`.
- tdesktop: the limits are user-settable and stored in `dbiCacheSettings` (4 fields). On read, `Assert(_cacheTotalSizeLimit > maxDataSize)`. Source: `storage/storage_account.cpp:1110, 1170-1180`.
- tdesktop settings UI: total limit options `TotalSizeLimitInMB(i)` = 200..900 MB for i<8, then 1 GB..10 GB; media limit options 100..900 MB then 1 GB..10 GB; media limit may not exceed half of total (`MediaSizeLimit(index) * 2 <= _totalSizeLimit`); time limit options up to `kMaxTimeLimitValue` ("Never"). `_totalSizeLimit = settings.totalSizeLimit + settingsBig.totalSizeLimit` and `_mediaSizeLimit = settingsBig.totalSizeLimit`. Source: `settings/sections/settings_local_storage.cpp:57-110, 1466-1472, 1999-2010, 2096-2110`.
- tdesktop: the user can clear by category. For tags Image/Sticker/Voice/VideoMessage/Animation it calls `_db->clearByTag(tag)`; for the "media" pseudo-tag 0xFFFF it calls `_dbBig->clear()` (the whole `media_cache`). Source: `settings/sections/settings_local_storage.cpp:62-73, 1770-1783`.
- Eviction algorithm (global per DB, not per tag; tags are only for stats and clear-by-tag):
  - `prune()` collects time-stale then size-stale keys. If `<= staleRemoveChunk (256)` it removes immediately; otherwise it removes in chunks of 256. Source: [storage_cache_database_object.cpp#L338-L402](https://github.com/desktop-app/lib_storage/blob/159bddb3ccea6a9008b3fc837df7a4ddbe12cc71/storage/cache/storage_cache_database_object.cpp#L338-L402).
  - Time rule: delete every entry whose `useTime <= before`, where `before = relativeNow - totalTimeLimit`. A zero limit disables it. Source: [#L292-L300, #L409-L433](https://github.com/desktop-app/lib_storage/blob/159bddb3ccea6a9008b3fc837df7a4ddbe12cc71/storage/cache/storage_cache_database_object.cpp#L409-L433).
  - Size rule (least-recently-used, by `useTime`): if `_totalSize - staleTotalSize > totalSizeLimit`, it picks the entries with the smallest `useTime` that together cover the excess (a `flat_multi_map` of oldest candidates). Source: [#L435-L478](https://github.com/desktop-app/lib_storage/blob/159bddb3ccea6a9008b3fc837df7a4ddbe12cc71/storage/cache/storage_cache_database_object.cpp#L435-L478).
  - It overshoots to the limit only (no low-watermark). Pruning is scheduled `pruneTimeout` (5 s) after `_totalSize > limit` or when the oldest entry is stale. Otherwise the timer fires at the oldest entry's expiry, at most `maxPruneCheckTimeout` (1 h). Source: [#L305-L335](https://github.com/desktop-app/lib_storage/blob/159bddb3ccea6a9008b3fc837df7a4ddbe12cc71/storage/cache/storage_cache_database_object.cpp#L305-L335).
- Access time: each successful `get` calls `recordEntryAccess` → adds to `_accessed` → flushed by `writeMultiAccess` (batched; after `writeBundleDelay` = 15 min or when `maxBundledRecords` = 16384 accessed). `useTime` is set from the relative clock in `writeMultiAccessBlock`. So eviction age is approximate, with up to 15 min lag. Source: [#L1027-L1035, #L1123, #L1161-L1200](https://github.com/desktop-app/lib_storage/blob/159bddb3ccea6a9008b3fc837df7a4ddbe12cc71/storage/cache/storage_cache_database_object.cpp#L1161-L1200).
- Big-file split: the 2 DBs differ only by path and by which keys go in. The "big" name is historical: now the derived render caches (see Q1). Both have the same defaults and eviction. There is no per-tag quota. A flood of one tag can evict others by `useTime`. Source: `storage/storage_account.cpp:1889-1938` (local) and the lib_storage code above.
- Sticker/reaction downloaded files go into `cache()` (tag Sticker). Per-chat or per-sticker-set exemption: none found in code read. A sticker that was not used in 31 days or that falls in the LRU tail of an over-limit DB is evicted, and the next display re-downloads it (Q4 path). Source: see Q1.
- Test hooks: the repo's own test notes say "documents land in `cache()` today; the `cacheBigFile()` removal guards a ..." which agrees with the split. Source: `test/test_web_cache.h:35` (local).

Web K
- No LRU, TTL or size-limit eviction found in `cacheStorage.ts` (no `navigator.storage.estimate`, no quota handling, grep over all files I downloaded). Entries are removed by explicit `delete(entryName)` (:182-184), `deleteAll()` (:186-189), `clearStoragesByNames` and `deleteEntries` in batches of 100 (:402-428). Source: [src/lib/files/cacheStorage.ts#L182-L190, #L394-L428](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/files/cacheStorage.ts#L394-L428). Unconfirmed: tweb may evict elsewhere (for example in an "app settings, storage" UI).
- Operation timeout: `defaultOperationTimeout = 15e3` ms for every Cache Storage call. Source: [cacheStorage.ts#L55, #L300-L338](https://github.com/morethanwords/tweb/blob/a332a1f60d7dcf166179f8b04fa07c216629d7db/src/lib/files/cacheStorage.ts#L300-L338).
- Browser-level eviction is outside the code (unconfirmed docs; not researched).

Web A
- TTL cleanup: entries carry an `X-Last-Access` header. Cleanup runs at start and every hour (`CLEANUP_INTERVAL = 1 h`) over `tt-media`, `tt-media-avatars`, `tt-media-progressive`, deleting entries whose last access is older than `CACHE_TTL = 5 days`. Reads refresh the header at most once a day (`ACCESS_THROTTLE`). It is skipped when a passcode is set. Source: [src/util/cacheApi.ts#L15-L20, #L94-L98, #L155, #L225-L262](https://github.com/Ajaxy/telegram-tt/blob/37a8b9bbb9e62ca712076eb5a40799ebfd5405e9/src/util/cacheApi.ts#L225-L262).
- No size-based eviction found. Entries over 512 KB (BlobUrl format) are not cached at all (Q1).

Android
- `AutoDeleteMediaTask`: per-dialog-type keep-media settings `keep_media_type_i`. Defaults: private chats forever, groups one month, channels one week, stories two days. A file is deleted if its last-usage time is older than the applicable period and not in use. Files in the cache dir (`MEDIA_DIR_CACHE`) with no dialog mapping (`dialogType < 0`) are skipped (`isCacheDir → continue`). Source: [AutoDeleteMediaTask.java#L44-L56, #L64-L135](https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/src/main/java/org/telegram/messenger/AutoDeleteMediaTask.java#L64-L135); [CacheByChatsController.java#L15-L48](https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/src/main/java/org/telegram/messenger/CacheByChatsController.java#L15-L48).
- Size limit: `cache_limit` preference in GB (default `Integer.MAX_VALUE`) triggers a size-based delete pass that skips `KEEP_MEDIA_FOREVER` files. Source: [AutoDeleteMediaTask.java#L142-L190](https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/src/main/java/org/telegram/messenger/AutoDeleteMediaTask.java#L142-L190).
- Animated-sticker frame cache: separately, files under `<cacheDir>/acache` older than 1 day are cleared each run via `Utilities.clearDir(..., time - 86400)`, whatever the keep-media settings. Source: [AutoDeleteMediaTask.java#L198-L205](https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/src/main/java/org/telegram/messenger/AutoDeleteMediaTask.java#L198-L205). This is the Android analogue of tdesktop's derived-frame DB. It is short-lived by design.
- Stickers are not explicitly exempt in the code read. Whether sticker document files escape the sweep depends on which dir they sit in and whether `lookupFiles` maps them to a dialog. Unconfirmed.

### Inferences
- Telegram Desktop gives the cleanest reference for a unified policy: one budget (1 GiB, 31 days) per cache DB with LRU by last-use, access time batched (about 15 min lag), clear by category tag. It never evicts a pinned/in-use sticker set; instead the next miss re-downloads.
- All eviction is lazy and cheap: delete the index entry and bytes, rely on "miss = re-download" (Q4). No client has a separate "is this asset still referenced" check.
- Derived render caches are treated as disposable (Android: 1 day; tdesktop: same budget but a separate DB so clear-media does not touch the originals). Our spec can mirror: separate "raw asset" and "derived/decoded" stores.

### Gaps
- Exact tdesktop DB size distribution for a real sticker/reaction workload (not measured).
- Web K quota/eviction behaviour under browser storage pressure (not researched; browser dependent).
- Android `CacheByChatsController.lookupFiles` mapping for sticker files, so exemption is unknown.
- The `tdesktop` v7.4.4 submodule pin of lib_storage (read master instead).

---

## 7. Server-side rate-limit behaviour for upload.getFile (cross-cutting)

### Takeaway
The docs give no numeric rate limit. The server answers with FLOOD_WAIT_X (wait exactly X s, no stated maximum) or FLOOD_PREMIUM_WAIT_X (download speed limit for non-Premium accounts, automatic retry after X s). Redirects exist for CDN and other DCs. File references expire and must be refreshed from their source.

### Cited Findings
- `FLOOD_WAIT_X`: "A wait of X seconds is required"; no maximum given. `FLOOD_PREMIUM_WAIT_X`: same, plus Premium removes the limitation. Source: [core.telegram.org/api/errors](https://core.telegram.org/api/errors) (via WebFetch extraction).
- Download spec: offset/limit alignment, 1 MB chunk rule, `small_queue`/`large_queue` parallelism caps from app config, hash verification via `upload.getFileHashes`, media DC preferred, `upload.fileCdnRedirect` handling. Source: [core.telegram.org/api/files](https://core.telegram.org/api/files).
- `FLOOD_PREMIUM_WAIT` is described as "only" received "when the user has uploaded tens of gigabytes or more" in the extraction of the files page. This is about the upload side and the extraction's wording is unclear, so treat as unconfirmed.
- `FILE_MIGRATE_X` (303): resend the same query to DC X. Source: [core.telegram.org/api/errors](https://core.telegram.org/api/errors).
- Android's native layer takes `FLOOD_WAIT_N` literally and re-schedules the same request at `now + N` (no cap), while Web K/Web A cap at 60 s for generic calls (Q3).
- I did not fetch `core.telegram.org/cdn` (CDN token/hash details) or the "refresh-actions" sub-page.

### Inferences
- A spec that says "wait exactly the server-supplied seconds, then retry the same request" matches all native clients. A "give up if > 60 s" rule exists only in the web clients and is a client choice, not a protocol rule.

### Gaps
- No documented request-per-second limit for `upload.getFile`.
- CDN page not read.
- Premium speed limit details (`upload_premium_speedup_*` config) not read beyond the names seen in Web K code.
