# How chat apps deliver sticker / emoji / reaction animation files

Date: 2026-12-11. Scope: naming, hosting (CDN), caching, protection of paid/private packs.
Legend: [local] = our own read-only notes on Zalo PC; [doc] = official doc; [inf] = inference, not a source fact.

## 1. Zalo PC (priority reference)

### Takeaway
Zalo PC keeps sticker metadata in a local SQLite `sticker` table whose rows carry full URLs (static, sprite, webp) plus a `checksum`; files are fetched over plain HTTP from a download-domain list that the server can swap live. Public sources only confirm that `zdn.vn` is a VNG-run CDN used by Zalo; the exact sticker/reaction hosts and URL shapes are not publicly documented.

### Cited Findings
- Sticker row fields in the client DB: `id, cateId, type, text, uri, fkey, status, stickerUrl, stickerSpriteUrl, stickerWebpUrl?, totalFrames, duration, effectId, checksum?, ext?, source?, fss?, fssInfo?, version?, extInfo?, fetchTs, updateState?` — [local] research_notes/zalo-pc-db-guide.md (sticker table, line ~474).
  - So the server hands the client URLs, not ids to be turned into URLs; one sticker has three renditions (static image, sprite sheet with `totalFrames`/`duration`, optional webp). `version` + `checksum` + `fetchTs` + `updateState` drive re-download.
- Sticker metadata is downloaded and updated by `vSga._saveStickerData / _updateSticker` (`_onUpdateResourceDone`, `_saveDbAndCheckUpdate`, `_updateStickersToDB`), written by `XS0u.addStickers` (insertMulti) — [local] zalo-pc-db-writers.md line 53 [observed].
- Reaction animation resources are separate: table `cocos-res` (`{path, data}`), written by `OjsN.writeToStore` when `fetchData` misses cache (first time over HTTP via `loadResources`); once more than 20 are cached the oldest entry is deleted (small LRU-ish cap) — [local] zalo-pc-db-writers.md line 180 [observed].
- Reaction icon resources: `effect_res` is written when a reaction-effect resource "has been generated or downloaded" (`zq+o genReactEffectResource`); `live_emoji` holds reaction type -> icon (`rType`, `rIcon`), seeded with defaults, extended when a new icon type is seen — [local] zalo-pc-db-writers.md lines 118-119.
- Upload dedupe: `db-stchecksum` (`CAYU`) caches checksum -> uploaded URL after a file upload, flush debounced 20 min, gated by config `md5CacheExpiration` — [local] zalo-pc-db-writers.md line 184. (Content-hash keyed dedupe on the upload side.)
- Server remote config can push a CDN-domain change live: the socket push channel `UPDATE_SERVER_CONFIG_BY_SOCKET` (`act:"server_info"`, `act_type:"update_config"`) currently applies only `download_domains_swap`. Other fixed pools: `download_pool_size: 20`, `max_pool_size: 50`, `concurrency_limit: 10` — [local] 2026-12-09-zalo-remote-config.md line 41; 2026-12-09-zalo-resource-sizing.md line 20.
  - Meaning: download hosts are server-configurable and hot-swappable (failover / re-routing without an app release).
- Reaction design decision already in our notes: animation files are cached on device so hover/playback need no network; Zalo behaviour when a file is missing was "not checked"; our decision = copy caching, decode ahead of time, show static image if missing — [local] zalo-pc-decisions-tradeoffs.md line 54.
- `download_retry` table exists (`url`), but no caller was found in these bundles — [local] zalo-pc-db-writers.md line 58 [unresolved].
- zdn.vn is described by a third-party domain page as a CDN operated by VNG Corporation used by Zalo for static and dynamic content, including user-generated content — summarised from search result [urlert.com/domains/zdn.vn](https://www.urlert.com/domains/zdn.vn) (aggregator, not primary; I did not fetch it).
- Sticker creators submit a ZIP/RAR set for review at stickers.zaloapp.com/register — per search snippet, consumer guide, e.g. [cellphones.com.vn guide](https://cellphones.com.vn/sforum/huong-dan-tai-va-su-dung-sticker-zalo-nhieu-chu-de-sieu-dang-yeu).

### Inferences
- [inf] The `sticker` row (url + sprite + frames + checksum + version) is the pattern to copy: catalogue sync gives URLs + checksum + version; blobs are fetched lazily and verified against the checksum.
- [inf] Because the client stores full URLs and a swappable domain list, host moves are cheap: URL path stays stable, domain is config.
- [inf] A cap of 20 for `cocos-res` suggests animation resources are treated as a small hot cache, not a pack mirror.

### Gaps
- No public source confirms zadn.vn vs zdn.vn for stickers, nor URL path shape, nor cache headers (searches returned nothing on `stickerSpriteUrl`). Would need a live capture (proxy) or the zca-js source to confirm.
- No evidence found of how Zalo protects paid sticker packs (signed URLs / token / referer). Not in local notes either.
- Prefetch policy (when whole packs are downloaded vs on first view) is not confirmed in our notes.

## 2. Telegram

### Takeaway
Telegram addresses every file by (id, access_hash, file_reference) and serves it from the owner DC; only popular public-channel media is ever offered through CDN DCs, and the CDN is treated as untrusted (encrypted per file, parts verified by SHA-256). Reaction animations are an `availableReaction` list of Document fields, synced by a list hash.

### Cited Findings
- `upload.getFile` downloads any file; for stickers/documents use `inputDocumentFileLocation` built from `id`, `access_hash`, `file_reference`; `thumb_size` is only for thumbnails or premium sticker effects; sticker-set icons use `inputStickerSetThumb` with `thumb_version` — [Telegram files API](https://core.telegram.org/api/files).
- Documents carry `dc_id`; if a media DC with that id exists, send the query there; `FILE_MIGRATE_X` means the file is on DC X — [files API](https://core.telegram.org/api/files).
- Chunk rules: offset/limit multiples of 4 KB (1 KB with `precise`), request must stay in one 1 MB chunk — [files API](https://core.telegram.org/api/files).
- On `FILE_REFERENCE_EXPIRED` / `FILE_REFERENCE_INVALID` the client must refresh the `file_reference` (separate "file references" article, which I could not fetch: /api/file_reference now redirects to /api/file-references) — [files API](https://core.telegram.org/api/files).
- Integrity: `upload.getFileHashes` returns SHA-256 per part; clients verify each part before saving — [files API](https://core.telegram.org/api/files).
- CDN: "Popular files from large public channels can be cached on CDN data centers"; only media from public channels with over 100,000 subscribers is eligible; "No private data is stored in or passed to the CDN DCs"; files kept in memory only with LRU eviction — [Telegram CDN](https://core.telegram.org/cdn).
- CDN DCs are "enemy territory": `upload.getFile` may answer `upload.fileCdnRedirect` (dc_id, file_token, `encryption_key`, `encryption_iv`); client then calls `upload.getCdnFile` per offset; file is AES-256-CTR encrypted, IV's last 4 bytes = offset/16 (random access) — [Telegram CDN](https://core.telegram.org/cdn).
- CDN trust: `help.getCdnConfig` gives CDN public RSA keys; each part checked against SHA-256 hashes (from redirect/reupload/`upload.getCdnFileHashes` on master DC); `cdnFileReuploadNeeded` -> `upload.reuploadCdnFile` on master DC then retry; `FILE_TOKEN_INVALID` -> fall back to master DC `upload.getFile`; CDN DCs accept only `getCdnFile`, `initConnection`, `invokeWithLayer` — [Telegram CDN](https://core.telegram.org/cdn).
- Reactions: `messages.getAvailableReactions(hash)` returns `availableReactionsNotModified` or a new list with new `hash`; each `availableReaction` has `reaction`, `title`, and Document fields `static_icon`, `appear_animation`, `select_animation`, `activate_animation`, `effect_animation`, `around_animation`, `center_icon` (lottie animated stickers and plain images), plus a `premium` flag — [Telegram reactions](https://core.telegram.org/api/reactions).
- Custom-emoji reactions: `appear_animation` and `select_animation` equal the custom emoji itself; `effect_animation` must match the normal emoji's effect, else a random animated sticker from the generic-animations set — [Telegram reactions](https://core.telegram.org/api/reactions).
- Uploaded file parts are temporary (minutes to hours); that is about uploads, not downloads — [files API](https://core.telegram.org/api/files).

### Inferences
- [inf] The reaction list is delivered like our catalogue sync: one hash, 304-style "not modified", each reaction = a fixed set of named parts (matches our 6-part react packs).
- [inf] Telegram has no URL; "naming" is (id, access_hash, file_reference). Private protection is by access_hash capability + file_reference expiry, not by CDN signing.
- [inf] CDN is only for public popular media; sticker sets (public) are fetched from the normal media DCs in practice. The docs do not say stickers go through CDN DCs.

### Gaps
- Telegram Desktop's on-disk cache layout for stickers/reaction animations (tdata, media cache, lottie frame cache) was not fetched; `file_references` page not read. Local clone notes exist ([local] memory: telegram-desktop-re) but were not re-read here.
