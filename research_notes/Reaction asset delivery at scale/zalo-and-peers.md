# Reaction / sticker / emoji asset delivery at scale: Zalo and peers (WhatsApp, Discord, Slack, LINE, Messenger)

Status: IN PROGRESS (created early; sections appended as research proceeds). Date 2026-12-12. Telegram deliberately excluded.
Legend: [local] = our own read-only notes on Zalo PC/Web (repo paths under research_notes/).

## 1. Zalo PC / Zalo Web (local evidence)

### Takeaway
Zalo PC stores sticker metadata in a local DB whose rows carry full server-supplied URLs plus checksum/version; blobs are fetched over HTTP from a server-swappable download-domain list; reaction animation files sit in a small capped cache. Zalo Web static code is served from a versioned CDN host with content-hashed file names. Exact sticker/reaction hosts, cache headers and auth are NOT confirmed anywhere in our evidence.

### Cited Findings
- Sticker table fields: `id, cateId, type, text, uri, fkey, status, stickerUrl, stickerSpriteUrl, stickerWebpUrl?, totalFrames, duration, effectId, checksum?, ext?, source?, fss?, fssInfo?, version?, extInfo?, fetchTs, updateState?` — [local] research_notes/zalo-pc-db-guide.md (via research_notes/CDN for reaction assets/chat_apps_asset_delivery.md section 1). Server gives URLs (not ids), three renditions per sticker, `version`+`checksum`+`fetchTs`+`updateState` drive re-download.
- Sticker data written by `vSga._saveStickerData/_updateSticker`, `XS0u.addStickers` — [local] research_notes/zalo-pc-db-writers.md line 53 (observed).
- CORRECTED 12 Dec 2026: table `cocos-res` `{path,data}` (HTTP fetch on miss, newest 20 kept) holds full-screen message effects (`fetchEffectInfoFromEffectId` → zip URL), NOT reactions. Reactions download nothing: icons are bundled emoji sprites (`pc-dist/emoji/`, 2091 emojis x 6 sizes) and the tap effect is drawn in code from a 64 px cut of the bundled sheet (`genReactEffectResource`, cached in `effect_res` 2 days) — [observed] in installed Zalo.app package.
- `effect_res` written when a reaction effect resource is generated or downloaded; `live_emoji` maps reaction type -> icon, seeded with defaults, extended when a new icon type appears — [local] zalo-pc-db-writers.md lines 118-119.
- Upload dedupe by content hash: `db-stchecksum` caches checksum -> uploaded URL, debounced flush 20 min, gated by `md5CacheExpiration` — [local] zalo-pc-db-writers.md line 184.
- Remote config: defaults in code; `GET /api/login/getServerInfo` after login; per-key type check, bad key keeps default; refresh every 1 h (sooner with backoff on failure); socket push `update_config` can apply at any time — [local] research_notes/2026-12-09-zalo-remote-config.md.
- Socket push `UPDATE_SERVER_CONFIG_BY_SOCKET` (`act:"server_info"`, `act_type:"update_config"`) applies only `download_domains_swap`; fixed pools `download_pool_size: 20`, `max_pool_size: 50`, `concurrency_limit: 10` — [local] 2026-12-09-zalo-remote-config.md line 41; 2026-12-09-zalo-resource-sizing.md line 20. Download hosts are therefore server-configurable and hot-swappable (failover without a release).
- Zalo Web static bundles: public path `https://zalo-chat-static.zadn.vn/v1/` with content-hash file names (e.g. `render.081738ba2350940a6b28.js`, `lazy/1.c72c0957b455ab70b73c.js`), listed with size and sha256 — [local] research_notes/zalo-web-storage-manifest.json and zalo-web-storage-evidence.md lines 13-27.
- Earlier finding (user-provided in task, not re-verified here): Zalo Web keeps no own copy of stickers; uses CDN URL + HTTP cache.
- Our decision already recorded: animation files cached on device so playback needs no network; copy caching, decode ahead, show static image if missing — [local] zalo-pc-decisions-tradeoffs.md line 54.

### Inferences
- The sticker row (URL + sprite + frames + checksum + version) is the pattern: catalogue sync supplies URL+checksum+version, blobs lazy-fetched and verified.
- URL path stable, domain is config, so CDN host moves need no release.
- Zalo PC has no per-reaction animation files to deliver; useful idea for us = code-drawn generic effect from the still as a fallback while the real clip downloads.

### Gaps
- Public sticker/reaction host (zadn.vn vs zdn.vn), URL shape, Cache-Control, signed URLs for paid packs, and eager vs lazy pack prefetch are not confirmed (would need a proxy capture).

