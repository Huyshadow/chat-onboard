# Zalo PC: public-source cross-check

Research date: **2026-11-12**. Target being compared: the local [macOS 26.11.10 guide](zalo-pc-db-guide.md). Read the [handoff](zalo-handoff.md) first. This pass used public documents and the existing guide only; it did not access databases, message content, sessions, credentials, or key values. No decryption procedures are reproduced here.

## Findings

Public evidence supports a device-centered history model, server-mediated delivery, and an implemented E2EE design. It does **not** independently establish the current desktop schema, exact write ordering, or server implementation. The main qualification is rollout: a 2022 protocol description and E2EE branches in a shipped client do not establish that every current conversation uses E2EE.

### 1. Phone history sync and server retention

Zalo's official [PC introduction](https://help.zalo.me/huong-dan/chuyen-muc/zalo-cong-viec/zalo-app-va-zalo-pc/) advertises synchronization across phone and computer, including accessing messages and files received on another device. The page does not specify transport, direction, retention windows, range handling, or database insertion. No publication date was visible in the retrieved article; search estimates of age are not a reliable publication date.

More precise current evidence comes from [Zalo Help: setting up zCloud and transferring old data](https://help.zalo.me/huong-dan/chuyen-muc/dich-vu-nang-cao/giai-dap-ve-zcloud/thiet-lap-va-chuyen-du-lieu-zalo-cu-len-zcloud/), sections “Cách thức Zalo lưu trữ dữ liệu trước khi thiết lập zCloud?” and platform support. It describes the pre-zCloud model as a local sender copy plus temporary server storage pending recipient download; server copies subsequently expire. It separately describes zCloud migration, initiated on iOS/Android, with desktop media gradually transferred afterward. Its desktop cleanup section warns that old local data not yet in zCloud cannot be accessed from other devices. The page exposed no exact publication/update date when opened; these are vendor claims as retrieved on the research date, not measured retention behavior.

**Cross-check:** this is compatible with guide §8b's phone-sourced historical recovery. It is not independent proof that `getConversationsFromMobile` or every missing-range request uses the phone. The code trace remains the evidence for that particular sync-v2 path. The correct scope is **“this traced range-sync path obtains history from the phone”**, rather than “all history always comes exclusively from the phone.” Real-time queued delivery, historical phone recovery, backup restore, and zCloud are distinct paths. The public source does not provide an exact queue expiry duration or protocol-level routing topology.

### 2. E2EE design versus rollout

The official [Zalo E2EE technical whitepaper](https://res-zalo.zadn.vn/help/0620_E2EE_Whitepaper.pdf) is dated **April 2022 on its cover**; the filename is not evidence of a June publication date. Printed pp. 15–19 describe X3DH and Double Ratchet for individual sessions, encrypted attachment upload using AES-256-GCM, group sender chains distributed over individual secure sessions, and Sesame-based multi-device session management. The latter sends copies to recipient devices and the sender's other devices. Printed p. 3 describes individual and group E2EE; p. 21 references Signal specifications. This is a vendor protocol description, not an external implementation audit or current availability matrix. [Whitepaper, printed pp. 3, 15–21](https://res-zalo.zadn.vn/help/0620_E2EE_Whitepaper.pdf#page=15).

The currently accessible official [terms-of-use FAQ, question 2](https://help.zalo.me/huong-dan/chuyen-muc/quan-ly-tai-khoan-zalo/tai-khoan/cac-van-de-thuong-duoc-quan-tam-ve-dieu-khoan-su-dung/) says Zalo is undertaking permission procedures with the authorities to deploy E2EE for personal conversations. The page did not expose a reliable publication/update date. This creates an unresolved **deployment timeline discrepancy** with the older whitepaper; it does not disprove the existence of E2EE code or explain whether earlier trials stopped, remain limited, or await broader deployment.

**Cross-check:** the guide's conditional `MSG_E2EE` send branch, distinct endpoints and E2EE state tables fit a client with separate encrypted and other message flows. Public documentation cannot establish which conversations, accounts, groups or devices currently qualify. Retain that conditional scope. The whitepaper's multi-device delivery also must not be conflated with phone-to-PC historical range sync. Local SQLCipher storage encryption is a separate property from E2EE on the wire.

**Source gap:** the whitepaper links an old upgrade-help URL, [cach-nang-cap-ma-hoa-dau-cuoi-cho-tro-chuyen](https://help.zalo.me/article/cach-nang-cap-ma-hoa-dau-cuoi-cho-tro-chuyen); it was inaccessible through the browsing tool. Historical media reports were discovered but not used as primary proof of technical scope. No verified current official conversation-size limit, default-enable policy or rollout date was found in this pass.

### 3. Local-storage and forensic publications

An original research publication directly covers desktop Zalo: **Jincheol Park et al., “A Study on Analysis and Decryption Methods of Instant Messenger Artifacts in PC Environments,” JKIISC 36(4), 1477–1493, August 2026**, DOI [10.13089/JKIISC.2026.36.4.1477](https://doi.org/10.13089/JKIISC.2026.36.4.1477). The [publisher record](https://public.thinkonweb.com/journals/jkiisc/digital-library/107995) and [KCI record](https://www.kci.go.kr/kciportal/ci/sereArticleSearch/ciSereArtiView.kci?sereArticleSearchBean.artiId=ART003368974) expose an abstract reporting reverse engineering of Zalo, Threema and Viber on Windows/macOS and identification of user, chat and attachment artifacts. **Only metadata and abstract were accessible**; the DOI/full-text route failed in this browsing environment. The abstract does not disclose Zalo build numbers or enough per-app implementation details to validate the guide's SQLCipher choice, key handling, schema or file layout. Search-engine “published” age labels conflicted with the explicit issue metadata; use the publisher's August 2026 issue date.

An independent author's original [desktop backup investigation](https://imtien.com/software-development/decrypting-zalo-desktop-backups/) reports examining a **Desktop V2 export on macOS in September 2026**. Its explicit scope is the exported backup container; it also notes a legacy V1 path and warns against generalizing to mobile, cloud or every app version. Treat it as a single-author implementation report, not a peer-reviewed audit. **A backup container is not the live SQLite storage format**, so its encryption description neither confirms nor contradicts SQLCipher in the guide. Account/key recovery details are intentionally excluded from this note.

For the generic engine behavior, [SQLCipher's maintainer repository](https://github.com/sqlcipher/sqlcipher#sqlcipher) documents that SQLCipher can operate on ordinary plaintext SQLite databases without a key, and supports conversion with `ATTACH` plus `sqlcipher_export`. This is consistent with a single shipped engine serving both plain shared DBs and encrypted per-user DBs. It does not identify Zalo's actual configuration, KDF, cipher version or page settings. The guide correctly leaves those settings unresolved.

### 4. Server architecture: historical evidence only

[“Inside Zalo,” VN Mobile Day 2013](https://www.slideshare.net/slideshow/inside-zalo-developing-a-mobile-messenger-for-the-audience-of-millions-vn-mobile-day-2013/21489528), attributed on the slides to Thanh Dao of VNG, describes a messaging/socket server and upload/download services, C++ core with Java business services, user-sharded connection servers, distributed database design, relay storage and persistent caching. This is a historical engineering presentation hosted on a third-party slide platform; its 2013 event is explicit in the title. Read the original slide transcript/images, not SlideShare's AI-enhanced summary.

The companion [“Zalo Real-time System: Architecture & Experience”](https://www.slideshare.net/slideshow/experience-lessons-from-architecture-of-zalo-real-time-system/24563016), attributed to Nguyen Quang Nam, describes a layered stack, C/C++ and Java, ZaCommServer with epoll/libevent, a binary connection protocol, PostgreSQL/MySQL and internal storage services (slides 9–15). Its exact date was not verified. Its early platform list and small user count make it historical context; that age assessment is an inference, not a publication timestamp.

**Cross-check:** neither presentation contradicts HTTP POST sends plus socket receives in a 2026 Electron client. They discuss another era and system layer. Neither proves the current backend still uses those products, maps the guide's endpoints to backend services, explains message-ID generation or confirms durability, ordering, queue semantics, fanout strategy, replica counts or current capacity. Do not infer Kafka, Cassandra, Redis or a particular current message-store product from generic architecture patterns or unrelated Zalo job postings.

## Claim-by-claim disposition

| Guide claim | Public cross-check | Disposition |
|---|---|---|
| §8b sync-v2 gets missing historical ranges from the phone | Vendor docs support device-resident history and cross-device sync; do not expose this protocol | Keep as local code observation, scoped to this path |
| §7 E2EE runs only for `MSG_E2EE` | Historical protocol design exists; present official FAQ leaves deployment unsettled | Keep the condition; add no universal/default E2EE claim |
| §5 encrypted per-user DBs and plain shared DBs | SQLCipher supports both modes; accessible forensic abstract lacks exact formats | Publicly compatible, not independently reproduced |
| §§2–4 partition naming, 17 logical DBs, WAL/pragmas, Electron utility-process routing | No version-matched public evidence found | Local artifact evidence only |
| §§7–8 HTTP send/socket receive, optimistic insert, success delete+insert, cursor ordering | Public architecture sources lack relevant client detail | Local code evidence only; no public confirmation |
| §10 table writer completeness and inactive schemas | No public writer map found | Keep scan/trace limits visible; public sources cannot establish absence |
| §9 unknown key source/KDF/page settings | No accessible version-matched primary result resolves them | Remain unknown; no key/data investigation performed |

## Remaining gaps and evidence discipline

1. A current official rollout statement reconciling the April 2022 whitepaper with the present FAQ is needed before describing production E2EE coverage.
2. A publicly accessible full text and tested versions for the August 2026 forensic paper are needed before comparing its database findings. The abstract alone is insufficient.
3. No public source found here specifies exact historical sync windows, phone-online requirements, request/response framing, or the phone-to-Core insertion chain. Continue that last item with code structure only.
4. No current production server architecture disclosure was verified. Historical diagrams should carry dates and should not be merged into the client trace as observed current backend internals.
5. Source claims, local static observations and inference are separate evidence classes. Public agreement does not upgrade a guide inference to an observation; lack of a public statement does not invalidate a precisely traced local code path.
