# Download reaction animations only when people see them

**Short answer.** The big apps we could check keep their servers safe in the same way: they ask for the reaction list rarely (about once an hour, with a cheap "nothing changed" reply), and they download the heavy animation files only when the user is about to see them. Our draft (PR #321) does the opposite on both points: it re-asks on every reconnect, and it pushes about **24 MB of uncompressed Lottie JSON per device** for the 20 non-bar reacts, from our own app server, with a Bearer token, so no shared cache can help. The changes you already discussed are right; this report adds three refinements: put a catalogue version in the connect reply, fetch animation parts one trigger at a time (not "all 5 parts when a react is on screen"), and add random jitter plus a server "slow down" signal to every retry.

> **Decided 12 Dec 2026.** (1) Download **everything on demand**, stills too: the list check stores rows and downloads nothing; the page asks for one part when a pill, the picker or a play needs it. (2) A tap or long press whose clip is not on the device plays a **generic code-drawn burst from the still**. (3) Retry rules **option B** below: the server's `Retry-After` is the brake, permanent errors stop, network errors back off with jitter, 5 tries per part. (4) Builtins move to a CDN later; until then and for custom reacts, the media route answers 429/503 with `Retry-After`.

Details follow. The strongest evidence is Telegram (official API docs plus the desktop, Web K and Web A client source). Zalo evidence comes from our own read-only notes on Zalo PC 26.11.10. **WhatsApp, Discord, Slack, LINE and Messenger were not researched**: the notes folders contain nothing about them, so this report makes no claims about those apps. No public source in the notes describes any app's real server load numbers for reaction files, so all statements about "how the server holds up" are inferred from the client and API design.

## Our current design costs about 24 MB per device; stills cost 53 KB

The bundled reaction folder in this repo (`frontend/src/renderer/assets/reactions/`) has 26 reacts. Each full react has one still (`idle.webp`, about 1.4 to 5.3 KB) and five Lottie JSON clips (`hover`, `center`, `around`, `effect`, `activate`). Measured on disk, assuming the six bar reacts are like, heart, haha, wow, sad and angry:

| What the other 20 reacts need | Files | Size (raw) |
|---|---|---|
| Stills (`idle.webp`) | 20 | **53 KB** |
| `hover` clips | 20 | 3.4 MB |
| `center` clips | 19 | 0.8 MB |
| `around` clips | 19 | 6.2 MB |
| `effect` clips | 19 | 8.9 MB |
| `activate` clips | 19 | 4.5 MB |
| **All animations** | 96 | **23.8 MB** |

The largest single clip is about 1 MB. Lottie JSON compresses well: with `gzip -9` all 20 reacts' animations shrink to about **2.7 MB** (8.9 times smaller). But the backend has no gzip or compression code at all (no match for `gzip` or `compress` in `backend/internal` or `backend/cmd`, on main or on `design/react-asset-sync`), so today each device would pull the raw 23.8 MB. The media route also answers `Cache-Control: private, max-age=31536000, immutable` (`backend/internal/core/adapters/http/media/range.go:33`), which tells any proxy or CDN not to share the file between users.

So the plain cost of the current design is: **every new device, and every device after a cache wipe, pulls 96 files and 23.8 MB from our app server**, with 3 downloads at a time (`DEFAULT_PART_CONCURRENCY = 3` in `part-queue.ts` on the PR branch). For 10,000 devices that sign in on a release day, that is about 238 GB from the origin, nearly all of it for animations most users never play. The stills for all 20 reacts cost 450 times less. This ratio is the main reason to split eager stills from lazy animations, and the numbers support the change you already agreed.

## Telegram asks for the list once an hour and gets "not modified"

Telegram's reaction list is one small global call, `messages.getAvailableReactions(hash)`. The reply is either the full list with a server-issued `hash`, or `availableReactionsNotModified` when the client's hash still matches ([Telegram reactions API](https://core.telegram.org/api/reactions)). This works like an HTTP ETag: an up-to-date client costs the server one tiny reply ([Telegram offsets and hash](https://core.telegram.org/api/offsets#hash-generation)).

How often the clients ask:

**Telegram Desktop 7.4.4** asks once at start, then on a timer **every 1 hour** (`kRefreshFullListEach = 60*60*1000`), and also **out of band when it meets a reaction id it does not know** (`preloadImageFor` and `resolve` call `refreshDefault()`). It does not ask on reconnect. Two requests in flight are merged into one, and a failed request resets the hash to 0 so the next try is a full fetch ([data_message_reactions.cpp](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/data/data_message_reactions.cpp), lines 48, 370-379, 752-755, 1014-1031, 1398-1401; read from a local clone). The list is not saved to disk, so each launch does one full fetch.

**Telegram Web A** also reloads the list **every 1 hour** (`GENERAL_REFETCH_INTERVAL`), but sends no hash ([telegram-tt reactions actions](https://github.com/Ajaxy/telegram-tt/blob/master/src/global/actions/api/reactions.ts), [config.ts](https://github.com/Ajaxy/telegram-tt/blob/master/src/config.ts)). **Telegram Web K** sends `hash: 0` and keeps the list in memory with no refresh timer ([appReactionsManager.ts](https://github.com/morethanwords/tweb/blob/master/src/lib/appManagers/appReactionsManager.ts)).

The official docs name no push update that says "the reaction list changed" ([Telegram reactions API](https://core.telegram.org/api/reactions)). So in Telegram a new reaction reaches users by the hourly poll or by the "unknown id" lookup, not by a push.

**Zalo PC** uses the same hourly shape for its server settings: defaults in code, `GET /api/login/getServerInfo` after login, then **again every 1 hour**, sooner with a growing wait after an error, plus a socket push (`update_config`) that in this build only changes the download-host list (`research_notes/2026-12-09-zalo-remote-config.md`). Our notes did not find how often Zalo refreshes its sticker or reaction list itself.

What this means for us. "Sign-in + every 1 h + need() for unknown keys" matches what Telegram Desktop does almost line for line, so the evidence **confirms** this change. Two refinements:

1. **Make the hourly call almost free.** Our `GET /reacts?since_rev=` already returns only changes after a cursor, so an up-to-date client gets an empty list. That is our version of "not modified". But it is still a per-user, authenticated database query. A cheaper option is to put the current catalogue `rev` in the connect reply (`HELLO_OK`). The client then calls `GET /reacts` only when that number is newer than its own. With this, reconnect can stay a trigger at zero cost, and a new react reaches online users at their next connect, not up to an hour later. (This is our own idea, not something an app was seen to do.)
2. **Spread the hourly timer.** If every client starts its 1 h timer at sign-in, a mass reconnect after a server restart lines all the timers up. Start the timer at 1 h plus a random 0 to 10 minutes. (Our inference; the Telegram code uses a fixed timer, but its list reply is a tiny global answer that is cheap to repeat.)

## Telegram downloads nothing when the list arrives

This is the biggest difference from our draft. In Telegram Desktop, receiving the reaction list **only creates file descriptions; it starts no download** (`data_message_reactions.cpp:1132-1158`; downloads start only from `checkStickerLarge()`/`automaticLoad`, [data_document_media.cpp](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/data/data_document_media.cpp)). Each part is fetched by a separate UI trigger:

| Trigger in Telegram Desktop | Part downloaded | Closest part in our pack |
|---|---|---|
| A message with that reaction is drawn | `center_icon` (or `select_animation`), rendered once to a small 64 px image | `idle.webp` still |
| Reaction picker strip opens | `appear_animation` + `select_animation` of each icon in the strip | `hover` |
| Picker icons loaded, or user hovers an existing reaction | `center_icon` + `around_animation` | `center`, `around` |
| Never (ignored by the desktop parser) | `static_icon`, `activate_animation`, `effect_animation` | (`activate`, `effect`) |

Sources: `data_message_reactions.cpp:711-796, 1408-1437`, [history_view_reactions_strip.cpp:385-432](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/history/view/reactions/history_view_reactions_strip.cpp) and [history_view_reactions.cpp:249-258, 750-757](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/history/view/reactions/history_view_reactions.cpp). The field meanings come from the [availableReaction constructor](https://core.telegram.org/constructor/availableReaction). The only reaction art shipped inside the desktop app is the three paid "star" effects; regular reactions come from the server.

The web clients are a little more eager, but still bounded. **Web K waits about 7.5 s after login, then fetches 4 parts for only the first 7 reactions, about 1 s apart** ([appReactionsManager.ts](https://github.com/morethanwords/tweb/blob/master/src/lib/appManagers/appReactionsManager.ts)). **Web A fetches 4 parts of every reaction on each list load**, but never the activate or effect clips ([telegram-tt reactions actions](https://github.com/Ajaxy/telegram-tt/blob/master/src/global/actions/api/reactions.ts)). No Telegram client was seen to download every part of every reaction up front. **Zalo PC downloads no reaction files at all** (see the next section). An earlier note linked its 20-entry `cocos-res` HTTP cache to reactions; the code shows that cache holds full-screen message effects, not reactions.

What this means for us. The evidence **confirms** "stills eager, animations lazy", and the size table shows why. It also **refines** the trigger. "Fetch all animations when a react is on screen" would still pull up to five clips (about 1.2 MB raw on average) for every react that scrolls past, most of which are never played. Fetch one part per trigger instead: the still when the react's row is stored (eager, 53 KB total); `hover` for the visible panel icons when the panel opens (3.4 MB for all 20, less if only visible icons load); `center` and `around` when the user hovers or taps an existing pill; and `activate` and `effect` when the user taps the react, or when a received tap must play. A part that is not ready when it should play is replaced by a generic effect drawn from the still (see the Zalo PC section below). Telegram does the same: an effect never waits for a download and falls back to an animation that is already loaded (`chooseGenericAnimation`, `data_message_reactions.cpp:~600-658`).

One open question for the user: if a received reaction plays its `effect` clip, the first time a user sees a new react from someone else the effect will be missed. That is the price of lazy fetching, and Telegram accepts it. If that is not acceptable for the 20 builtins, a middle path is Web K's: after an idle delay, prefetch a short list (for example the 6 most-used non-bar reacts), slowly, one at a time.

## The client, not the server, does most of the load control

Telegram's server-side scale tools are documented: separate CDN data centres that hold popular files in memory with LRU eviction, files encrypted so the CDN cannot change them, a per-part SHA-256 check against hashes from the main server, and "flood wait" errors that tell a client to wait N seconds ([Telegram CDN](https://core.telegram.org/cdn), [Telegram files API](https://core.telegram.org/api/files)). But the CDN is documented only for media from **public channels with more than 100,000 members**; no source says reaction or sticker files go through it ([Telegram CDN](https://core.telegram.org/cdn)). So Telegram's own reaction files likely come from its normal media servers, and the load is kept low by the client behaviour above, not by a CDN.

The clients act as their own brake:

**Concurrency.** Telegram's config sets a soft limit of **5 parallel small-file downloads per data centre** ([Telegram files API](https://core.telegram.org/api/files), [config](https://core.telegram.org/api/config)). The desktop client starts with 1 session per data centre (up to 8), grows its window only after successful parts, and removes a session after 4 slow requests (8 s or more) ([download_manager_mtproto.cpp](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/storage/download_manager_mtproto.cpp), lines 23-26, 229-340). Zalo PC drops its image pool from 6 to 3 when more than 18 of the last 20 checks hit network errors (`research_notes/2026-12-09-zalo-resource-sizing.md`), and has fixed download pools (`download_pool_size: 20`, `concurrency_limit: 10`).

**Retry.** On a network error or 5xx, Telegram Desktop resends after **1 s, doubling on each repeat**, and stops growing after it passes 60 s. On `FLOOD_WAIT_N` it waits exactly N seconds. **Any other error (such as 400 or 404) cancels the download, and it is not retried silently** until settings change or the user saves the file ([mtp_instance.cpp:1583-1630](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/mtproto/mtp_instance.cpp), [data_document.cpp:1055-1061](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/data/data_document.cpp)). Web A retries a media file **at most 5 times, 250 ms x 2^n**, and merges duplicate requests for the same URL ([mediaLoader.ts](https://github.com/Ajaxy/telegram-tt/blob/master/src/util/mediaLoader.ts)).

**Immutable files.** A Telegram document is cached on disk by (data centre, document id) only. A refreshed access token does not touch the cache, and a changed animation gets a new id, so caches never need to be cleared ([image_location.cpp:457-520](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/ui/image/image_location.cpp)). Our store keyed by sha256 already has this property.

**Cache size.** Telegram Desktop keeps stickers and reaction files under 10 MB in an on-disk cache bounded at **1 GB and 31 days** by default ([lib_storage storage_cache_types.h](https://github.com/desktop-app/lib_storage/blob/master/storage/cache/storage_cache_types.h)). The web clients use the browser Cache API and leave eviction to the browser ([tweb cacheStorage.ts](https://github.com/morethanwords/tweb/blob/master/src/lib/files/cacheStorage.ts), [telegram-tt config.ts](https://github.com/Ajaxy/telegram-tt/blob/master/src/config.ts)). Our 26 builtins total about 30 MB raw, so a size limit is not urgent for builtins, but custom reacts can grow without limit and need one later.

Compared with this, our draft's retry has three gaps. **The backoff has no jitter** (`defaultBackoffMs = min(60 s, 1 s x 2^(n-1))`), so after a server restart all clients that failed together retry together, at 1, 2, 4 and 8 s. **It does not read a "slow down" answer** from the server, such as 429 or 503 with `Retry-After`. And **a part that fails its check is retried forever**: in `part-queue.ts` a 4xx that the API marks as not retryable is dropped (and queued again at the next sync), but a `Rejected` part (wrong size, sha256 or format) always counts as retryable, so a broken file on the server is downloaded again about every 60 s on every device until it is fixed. Telegram's rule is clear: retry network errors and 5xx, wait as told on flood errors, and give up on everything else.

## When the server is down, reactions are decoration

Telegram Desktop shows no spinner or error for a missing reaction file. If the icon is not downloaded, the button skips the image and still draws the count and avatars; the picker shows an icon only once its files are loaded and restarts a load if the cached file vanished ([history_view_reactions.cpp:532-580](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/history/view/reactions/history_view_reactions.cpp), [history_view_reactions_strip.cpp:385-432](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/history/view/reactions/history_view_reactions_strip.cpp)). A failed list request resets the hash, so the next hourly tick or the next unknown-id lookup repairs the state with no extra recovery code (`data_message_reactions.cpp:1028-1031`). Our own earlier decision says the same: animation files are cached so playback needs no network, and a missing file shows the static image (`research_notes/zalo-pc-decisions-tradeoffs.md`, line 54).

Our draft already pauses the queue offline and draws a placeholder, which matches. The one thing to keep is that the still is part of the "eager" set: with stills on every device, a server outage only removes animations, never the react itself.

## A CDN can wait, but the URLs must be ready for one

Zalo PC's sticker rows store **full URLs for three renditions plus `checksum` and `version`**, and its download host list can be swapped live by the server push `download_domains_swap` (`research_notes/zalo-pc-db-guide.md`, sticker table; `2026-12-09-zalo-remote-config.md`, line 41). Zalo Web serves its static code from a CDN host with content-hash file names (`research_notes/zalo-web-storage-evidence.md`, lines 13-27). Telegram's CDN design treats the CDN as "enemy territory" and checks every part against hashes from the main server ([Telegram CDN](https://core.telegram.org/cdn)). Both point to the same rule: **the file name carries the content hash, the host is configuration, and the client checks the hash**. Then any cache in front can be dumb and untrusted.

With lazy animations, the origin load drops so far that a CDN is not needed to "hold up" at our size, so "CDN later" is **confirmed**. But two things in the draft block a CDN or any shared cache from ever helping, and they are cheap to fix now:

1. **Public builtin parts are fetched with a Bearer token and served as `private`.** A shared cache will not store them, and sending our token to a third-party CDN would leak it. Serve builtin and published vendor parts on a public, unauthenticated, content-addressed path (for example `/react-parts/<sha256>`) with `Cache-Control: public, max-age=31536000, immutable`. Keep custom and private reacts on the authenticated `GET /media/<id>`. A content hash in the URL makes `immutable` safe, because any change is a new URL ([MDN HTTP caching](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Caching), [RFC 8246](https://www.rfc-editor.org/rfc/rfc8246)).
2. **No compression.** Gzip on JSON responses cuts the animation bytes by about 9 times in our measurement. That is a bigger win than a CDN at our scale.

When a CDN is added, its request collapsing lets **as few as one request reach the origin** for a cold file ([CloudFront Origin Shield](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/origin-shield.html), [Cloudflare revalidation](https://developers.cloudflare.com:2053/cache/concepts/revalidation)). Upload new files before publishing the catalogue rows that point to them, so a client is never told about a hash the host cannot serve.

## Zalo PC ships its reactions in the app and draws the effect in code

Checked read-only in the installed Zalo PC package on 12 Dec 2026:

- **Icons are bundled.** `pc-dist/emoji/` holds 2091 emoji images in 6 sizes (16 to 64 px), plus content-hashed sprite sheets (`assets/emoji.*.png`, `emoji-xs`, `emoji-md`). A reaction is one of these emojis.
- **The tap effect is code, not a file.** `REACTION_EFFECT` cuts a 64 px copy of the emoji from the bundled sheet onto a canvas (`genReactEffectResource`) and animates it with a generic particle-style effect. The cut image is stored in `effect_res` for 2 days (`1728e5` ms); expired ones are rebuilt one at a time, 3 minutes apart. No network.
- **`cocos-res` is not for reactions.** That HTTP cache (newest 20 kept) holds full-screen message effects: `fetchEffectInfoFromEffectId` → zip URL → fetch. Seasonal keyword effects also fetch images on demand. Neither touches reactions.
- **Not traced:** what the `LOTTIE_EFFECT` type loads, and whether Zalo mobile or Zalo Web use per-reaction Lottie files.

What this means for us. Zalo PC avoids the delivery problem by having no per-reaction animation files. We have one Lottie set per react, so we still need lazy downloads. Its idea is still useful as a **fallback**: when a tap must play and its `effect`/`activate` part is not on the device yet, play a generic code-drawn effect built from the react's still (already downloaded eagerly), and start the download in the background. Every tap then shows something, with no network wait, and later taps play the real clip. This closes the gap of lazy loading, where the first received tap of a react the device has never seen would otherwise play nothing.

## Old react files are never deleted

#321 deletes only temp files from the part store, never a finished part. When the server replaces a react (rev+1), the new part has a new sha256, so the device saves it under a new name, and the old file stays in Cache Storage (web) or `userData/reacts/` (desktop) for good. Each replace leaves one orphan behind: small, but it never stops growing.

| | Size | Cleanup needed |
|---|---|---|
| Bar 6 | In the app | None |
| Builtin 20 | Up to ~24 MB, fixed set | Delete old versions after a replace |
| Custom | Grows, up to 10 MB each | Delete old versions, plus least recently played over a limit |

Builtins need no "least recently played" limit, because the set is fixed and keeping it all costs at most 24 MB. The fix is one cleanup pass after each catalogue check: delete any saved part whose sha256 no row in the local `reacts` list points to. Retired reacts keep their row (old messages still draw them), so their files stay. The same pass removes the files of a custom react that was deleted or replaced. Custom reacts then also need a size limit that deletes the least recently played files first.

## Retries: the server is the brake, the client keeps the limits

The risk: today's queue retries every failed part forever (1 s, doubling, capped at 60 s, no jitter), and a `Rejected` part counts as retryable. One broken file seen by 1,000,000 devices is about **16,000 requests per second for that part, with no end**, and after a server restart all devices retry in step.

Telegram does not retry less than we do; it survives because (a) nothing downloads up front, (b) the server can answer `FLOOD_WAIT_N` and every client waits exactly N seconds, (c) any error other than network/5xx cancels the download, and (d) files never change under the same id. Web A also stops after 5 tries.

| | A. Keep today's | **B. Server brake + client limits (chosen)** | C. Strict client limits only |
|---|---|---|---|
| Rules | Retry forever, 1 s→60 s, no jitter | `Retry-After` pauses the whole queue; permanent errors stop; network/5xx back off with full jitter up to 60 s; 5 tries, then wait until the page needs the part again | Per-part cooldown 30 s→1 h + whole-queue pause after ~5 failures in a row |
| 1M devices, broken file | ~16k req/s per part, forever | 1 request per device, then silence | 1 request per device per cooldown step |
| Server overloaded | Clients retry in step and pile on | Server says "wait N s", everyone goes quiet | Clients guess; server cannot steer |
| Recovery after a short blip | Fast | Fast | Slow (up to 1 h of fallback effect) |
| Who sets the load | Nobody | The server, live | Client constants (needs an app update) |
| Work | None | Client small; server sends `Retry-After` | Client medium; server none |

Costs of B: `Retry-After` only helps if the server sends it before it is too busy to answer, so it sits in front of the work (an in-flight cap and a per-caller bucket on react-part downloads). Stopping on permanent errors means a file fixed without a rev bump is not fetched again until the next session, so a changed file must always bump the rev (a replace already does). Jitter makes the average retry a little slower. The 5-try limit may give up on a part that would have arrived on try 6; the fallback effect plays and the next need tries again.

**With a CDN.** Good builtin files become edge cache hits, so retries for them stop reaching our server, and the CDN can send `Retry-After` itself. It does not help with: errors (most CDNs do not cache 404s, so retries for a broken file pass through to the origin), custom reacts (private, Bearer-authenticated, stay on `GET /media/<id>`), the per-user list call, or the bill (every retry is a paid request). So the client rules of B stay, and the origin's `Retry-After` matters mainly for custom reacts.

## Conclusion

The research changes where the risk sits. The catalogue call was the item we planned to fix first, but with `since_rev` it is already small; the real cost in the draft is the eager download of animations, which is about 450 times heavier than the stills and grows with every device and every new react. The pattern across the evidence is that the client decides almost all server load: when it asks, how much it asks for, how many requests it runs at once, and when it stops. A CDN only multiplies good client behaviour; it cannot fix eager or synchronized clients. Gaps remain: no evidence on WhatsApp, Discord, Slack, LINE or Messenger, no capture of Zalo's real sticker URLs, headers or refresh rate, and no public server load figures from any app.

**Recommended changes, in priority order:**

1. **Download every part on demand** (decided 12 Dec). The list check downloads nothing; the page asks for one part when it needs it: the still when a pill or picker icon shows, `hover` when the panel opens, `center`/`around` on hover or tap of a pill, `activate`/`effect` on tap or when a received tap must play. If a clip is not ready, play a generic code-drawn burst from the still and download the part in the background, so later taps play the real clip. (First sign-in cost: ~23.8 MB → 0.)
2. **Retry rules B** (decided 12 Dec). Honour `Retry-After` on 429/503 for the whole queue; give up on 4xx and on `Rejected` parts until the react's rev changes; back off network errors and 5xx with full jitter, 1 s up to 60 s; at most 5 tries per part, then wait until the page needs it again.
3. **Server brake on react-part downloads.** `GET /media/{id}` for react parts answers 503 + jittered `Retry-After` over an in-flight cap, and 429 + `Retry-After` when a caller's bucket is empty (in memory, no Redis).
4. **Delete orphaned react files.** After each catalogue check, delete any saved part whose sha256 no `reacts` row points to (old versions after a replace, deleted custom reacts). Retired reacts keep their files. For custom reacts, also add a size limit that deletes the least recently played files first.
5. **Refresh the catalogue at sign-in, every 1 h (plus a random 0-10 min), and on need() for unknown keys.** Better still, send the current catalogue `rev` in `HELLO_OK` and call `GET /reacts` only when it changed.
6. **Turn on gzip** for JSON parts on the server (about 9 times fewer bytes).
7. **Serve public builtin parts on an unauthenticated, hash-named path** with `public, max-age=31536000, immutable`; keep custom reacts on `GET /media/<id>`. This makes a CDN a config change later.
8. **Later:** make the download host a server setting that can be changed live, and add a CDN with request collapsing when traffic needs it.
