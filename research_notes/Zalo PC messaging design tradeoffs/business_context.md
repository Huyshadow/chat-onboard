# Business and product context behind Zalo PC's messaging design

Research date: 2026-11-13. Web search and public pages only; no Zalo login. Builds on (does not repeat in full) [zalo-public-research.md](../zalo-public-research.md). Facts carry an inline source. Lines tagged **[inferred]** are reasoning, not sourced facts. Figures older than 2024 are labelled with their year.

## 1. Zalo's scale and market position

### Takeaway
Zalo reaches nearly every Vietnamese internet user: about 79 to 80 million MAU and about 2.1 billion messages a day in 2025, against roughly 80 to 86 million internet users. It also serves as government and business infrastructure (17,000+ public-sector Official Accounts). At this scale, server-side storage cost and the latency of every send dominate design trade-offs.

### Cited Findings
- 79.2 million MAU in Q3 2025, up from 77.6 million a year earlier; about 2.1 billion messages sent per day; described as Vietnam's dominant messaging and voice-calling platform, ahead of Facebook Messenger (Frost & Sullivan). Article dated 29 Dec 2025. — [Tuoi Tre News](https://news.tuoitre.vn/vietnams-80-million-user-messaging-giant-zalo-puts-spotlight-on-parent-vngs-business-103251229150347905.htm)
- H1 2025: 78.3 million MAU and about 2 billion messages a day. — [VietNamNet](https://vietnamnet.vn/en/zalo-s-number-of-users-hits-78-3-million-putting-telcos-at-pipeline-trap-2436470.html)
- A survey-based report says 85% of Vietnamese use Zalo, ahead of global apps (headline only checked). — [VietNamNet](https://vietnamnet.vn/en/zalo-used-by-85-of-vietnamese-surpassing-global-apps-2406688.html)
- By end-2024, more than 17,000 Official Accounts were run by government agencies and public-service providers, with 40+ million followers. VNG said revenue from value-added and business services on platforms including Zalo doubled in 2024. Zalo's own revenue is not disclosed. — [Tuoi Tre News](https://news.tuoitre.vn/vietnams-80-million-user-messaging-giant-zalo-puts-spotlight-on-parent-vngs-business-103251229150347905.htm)
- VNG posted consolidated net losses of VND2.3 trillion in 2023 and VND1.18 trillion in 2024, with losses narrowing sharply in 9M 2025. — [Tuoi Tre News](https://news.tuoitre.vn/vietnams-80-million-user-messaging-giant-zalo-puts-spotlight-on-parent-vngs-business-103251229150347905.htm)
- Q2 2026: the headline says VNG's profit after tax rose 30x "as AI lifts Zalo, fintech businesses". The body was paywalled. A search snippet credits DealStreetAsia with 81.3M Zalo MAU and about 24M monthly users of AI features, but the period is unverified (possibly 2026). — [DealStreetAsia, 30 Jul 2026](https://www.dealstreetasia.com/?p=490689)
- Vietnam had 79.8M internet users in Jan 2025 (+0.3% YoY) and 127M cellular connections. — [DataReportal Digital 2025 Vietnam](https://datareportal.com/reports/digital-2025-vietnam)
- Group size: a default group holds up to 200 members. A group can be upgraded to a "community" (cộng đồng) of up to 1,000 members if the admin's account is verified (retail tech blogs, Jan 2025, not official). — [Viettel Store](https://viettelstore.vn/tin-tuc/nhom-zalo-toi-da-bao-nhieu-nguoi-cach-xac-tai-khoan-de-tao-nhom-zalo); [CellphoneS Sforum](https://cellphones.com.vn/sforum/nang-cap-nhom-zalo-len-cong-dong)
- Monetisation pressure: Zalo cut free features and introduced paid tiers (2024 to 2025 reporting). — [VnEconomy](https://vneconomy.vn/zalo-bop-tinh-nang-don-duong-thu-phi-nguoi-dung.htm); [VnExpress Intl: paid verification messages](https://e.vnexpress.net/news/tech/zalo-demands-paid-messages-now-for-once-free-verification-4846582.html)

### Inferences
- [inferred] About 2.1B messages a day is roughly 24k messages/s on average, with much higher peaks. Keeping send off the client's critical path (optimistic UI, temp row written without waiting) and using stateless HTTP POST for sends both make sense at this volume. HTTP sends can be load-balanced and retried independently of the long-lived push sockets.
- [inferred] The company lost money through 2024 and then pushed paid storage (see §3). That gives a strong cost reason to avoid a Telegram-style "keep all history on the server forever" model and to push history storage onto user devices.
- [inferred] Groups of 200 to 1,000 members make per-recipient bookkeeping expensive (receipts, reactions, unread counts). Aggregating reactions per message, caching them in memory and flushing on a timer, and loosely consistent unread counters are typical ways to handle write amplification in large groups.
- [inferred] Heavy work and government use on PC (OAs, office groups) means users expect a desktop client that feels instant and tolerates bursty fan-out in busy groups, more than perfect cross-table atomicity.

### Gaps
- No official VNG investor document with Zalo MAU, group-count or message-volume breakdowns was retrieved. Figures are press-reported from VNG releases.
- No sourced data on the share of Zalo users on PC/web vs mobile, or Zalo PC's DAU.
- No official current group or community size limits from help.zalo.me.

## 2. Device and network reality; multi-device rules

### Takeaway
Vietnam is mobile-first: the phone is the identity and primary device, and the PC/web is logged in from the phone by QR code. Mobile networks were fast by 2025, but connectivity on the move and on Wi-Fi remains variable. Public sources describe one active web/PC session at a time, with a new login displacing the previous web/PC session.

### Cited Findings
- Median cellular download speed was 75.72 Mbps (Jan 2025) and fixed broadband 153.99 Mbps. Mobile speed rose about 167% in the 12 months to Aug 2025. — [DataReportal 2025](https://datareportal.com/reports/digital-2025-vietnam); [DataReportal 2026](https://datareportal.com/reports/digital-2026-vietnam)
- Vietnam ranks third in ASEAN for mobile internet speed (2026 report, headline-level). — [Bac Ninh TV](https://en.baobacninhtv.vn/vietnam-ranks-third-in-asean-for-mobile-internet-speed.bbg?p=2)
- PC login is by QR scan with the phone or by phone number. History sync on PC is started under Settings → "Đồng bộ tin nhắn" → "Đồng bộ ngay" and must be confirmed on the phone within a short window (one guide says about 2.5 minutes). It takes seconds to minutes depending on data volume. — [GHN blog](https://ghn.vn/blogs/tip-ban-hang/cach-dong-bo-tin-nhan-zalo-tren-dien-thoai-va-pc); [Hacom](https://hacom.vn/dong-bo-tin-nhan-zalo-tren-may-tinh-va-smartphone-de-dang)
- Guides distinguish "sync" (keep chats visible on both devices) from "backup/restore" (needed when changing devices or reinstalling). PC → phone transfer is described as limited. PC export/import uses a .zip file. — [Hacom](https://hacom.vn/dong-bo-tin-nhan-zalo-tren-may-tinh-va-smartphone-de-dang); [CellphoneS Sforum](https://cellphones.com.vn/sforum/dong-bo-va-sao-luu-tin-nhan-zalo-pc-nhanh-chong-de-thuc-hien)
- Multi-device: logging into web/PC on a second computer automatically logs out the earlier web/PC session (blog guide). A web session is tied to a device token, cookie and localStorage, and a second tab overrides the first. Up to 3 accounts can be used on one device. Android keeps one logged-in account at a time. — [Viettel Store](https://viettelstore.vn/tin-tuc/dang-nhap-zalo-tren-2-may-tinh); [Viblo](https://viblo.asia/p/cach-tach-ho-so-trinh-duyet-cho-nhieu-tai-khoan-zalo-oa-tren-mot-may-tinh-K9Vy8O00LQR); [FPT Shop](https://fptshop.com.vn/tin-tuc/thu-thuat/cach-khac-phuc-loi-dang-nhap-zalo-tu-cac-thiet-bi-khac-60645)
- The 2022 E2EE whitepaper describes Sesame-based multi-device sessions, with copies sent to the recipient's devices and the sender's other devices. — [Zalo E2EE Whitepaper, Apr 2022](https://res-zalo.zadn.vn/help/0620_E2EE_Whitepaper.pdf#page=15)

### Inferences
- [inferred] The phone is the root of identity and history: QR login from the phone, phone confirmation for sync, zCloud set up only on the phone (§3). That makes "PC may start empty; gap sync pulls history from the phone" a natural design rather than a shortcut.
- [inferred] A one-PC/web-session rule bounds per-account fan-out and key-distribution cost (E2EE per-device sessions) at 80M-user scale. It also matches the project's own multi-tab lock / "Use here" behaviour.
- [inferred] Optimistic send plus HTTP retry suits laptops that sleep, switch Wi-Fi, or tether to phones. Because the push socket may be down while an HTTP request still succeeds, decoupling send (POST) from receive (WebSocket) degrades gracefully.
- [inferred] Low-end office PCs: one SQLite file per conversation keeps each DB small (fast open, small WAL, cheap vacuum, deletion by dropping a file), and an encrypted file per conversation limits blast radius. There is no public data on Zalo users' PC hardware, so this is a design rationale, not a measured constraint.

### Gaps
- No official help.zalo.me statement on the maximum number of concurrent PC/web sessions, or on whether PC and web can run simultaneously, was retrieved.
- No public data on PC hardware specs of Zalo users in Vietnam.
- No official statement on whether phone-sourced sync requires the phone to be online (guides imply yes, via the confirmation pop-up).

## 3. Product history and policy: storage, regulation, E2EE, features

### Takeaway
Zalo's stated storage model is device-resident: the server holds a message only until the recipient downloads it, then the server copy expires. Long-term cross-device history is a paid product (zCloud) whose free quota was cut in 2024. Vietnam's regulation (Decree 53/2022 localisation, Decree 13/2023 and the 2026 PDP Law) plus the 2025 to 2026 terms-of-service backlash make holding less on the server attractive. E2EE has a published 2022 protocol for 1:1 and groups, but its deployment is tied to regulatory permission and remains unclear.

### Cited Findings
- **Storage model (official):** "Phía người gửi: tin nhắn sẽ được chuyển lên máy chủ, đồng thời lưu một phiên bản trên thiết bị" (the sender's message goes to the server and a copy is kept on the device). The server keeps it until the recipient downloads it, then "Các dữ liệu tin nhắn trên máy chủ sau đó sẽ hết hạn lưu trữ" (server copies then expire). zCloud setup is iOS/Android only. Desktop media migrates to zCloud gradually afterward. Desktop data not yet in zCloud cannot be accessed from other devices. Migration takes hours to days. No retention duration is given. — [Zalo Help: zCloud setup](https://help.zalo.me/huong-dan/chuyen-muc/dich-vu-nang-cao/giai-dap-ve-zcloud/thiet-lap-va-chuyen-du-lieu-zalo-cu-len-zcloud/)
- **Free quota cut:** on 21 Aug 2024, Zalo halved free cloud storage from 1 GB to 500 MB without notice. Files over the limit are kept for one week, then removed. 100 GB costs VND490,000/yr (more than Google Drive's VND450,000). — [VnExpress International](https://e.vnexpress.net/news/business/companies/zalo-slashes-cloud-storage-without-notice-4783935.html)
- A Feb 2025 report says the cut also restricted external backups, steering users to zCloud (from VND490,000/yr). A "zCloud Mini" at VND20,000/month appears in a headline (unverified). — [VnExpress Intl search result](https://e.vnexpress.net/news/business/companies/zalo-slashes-cloud-storage-without-notice-4783935.html); [VnReview](https://vnreview.vn/threads/zalo-ra-goi-zcloud-mini-gia-20-000-dong-thang-them-tinh-nang-gui-anh-chat-luong-goc-khong-nen.66512/latest)
- **Decree 53/2022/ND-CP** (effective 1 Oct 2022) implements the 2018 Cybersecurity Law. It covers messaging, voice and video calls, email and online chat. Covered data must be stored in Vietnam for at least 24 months after a storage request, and violation-related system logs for at least 12 months. Domestic-enterprise application and the meaning of "store in Vietnam" are ambiguous. — [US ITA](https://www.trade.gov/market-intelligence/vietnam-cybersecurity-data-localization-requirements); [Allens](https://www.allens.com.au/insights-news/insights/2022/08/Vietnam-issues-new-guidance-on-data-localisation-requirement/); [Tilleke & Gibbins](https://www.tilleke.com/insights/what-do-vietnams-new-data-localization-requirements-mean-for-domestic-enterprises/?page=18)
- **Decree 13/2023/ND-CP / PDP Law:** Zalo adjusted terms on sensitive data in 2024 under Decree 13. The late-2025 terms push is linked to the Personal Data Protection Law effective 1 Jan 2026. The new terms allowed sharing account data with VNG affiliates; non-acceptance led to account deletion after 45 days. The National Competition Commission (Ministry of Industry and Trade) demanded documents on collection, processing, storage and sharing, citing Decree 13 Art. 3 and Art. 11(7). Zalo and TikTok were fined for consumer-rights violations (reported totals vary: about VND1.7bn combined vs VND810m). — [VnEconomy](https://vneconomy.vn/uy-ban-canh-tranh-quoc-gia-yeu-cau-vng-giai-trinh-vu-zalo-thu-thap-du-lieu-nguoi-dung.htm); [VnEconomy: delete data if not agreed](https://vneconomy.vn/neu-khong-dong-y-cap-nhat-dieu-khoan-moi-zalo-co-nghia-vu-phai-xoa-du-lieu-cua-nguoi-dung.htm); [Doanh nghiệp Hội nhập, Jun 2026](https://doanhnghiephoinhap.vn/zalo-va-quyen-rieng-tu-den-lan-song-doi-bo-am-tham-nguoi-dung-khong-con-lua-chon-124477.html); [VnBusiness](https://vnbusiness.vn/zalo-tiktok-bi-phat-gan-17-ty-dong-vi-vi-pham-quyen-loi-nguoi-tieu-dung.html); [Tuoi Tre News: Zalo responds to backlash](https://news.tuoitre.vn/zalo-responds-to-backlash-over-updated-terms-of-service-in-vietnam-10325123116381913.htm)
- **E2EE:** the whitepaper (cover dated April 2022) describes X3DH + Double Ratchet for 1:1, group sender chains distributed over pairwise sessions, AES-256-GCM attachments and Sesame multi-device, based on Signal specs. — [Zalo E2EE Whitepaper](https://res-zalo.zadn.vn/help/0620_E2EE_Whitepaper.pdf)
- A consumer guide (undated) says E2EE applies to personal chats and is "about to" roll out to groups with fewer than 10 members. — [Mytour](https://mytour.vn/vi/blog/bai-viet/huong-dan-cach-bat-tinh-nang-ma-hoa-dau-cuoi-e2ee-tren-ung-dung-zalo.html)
- The current terms FAQ says Zalo is carrying out permission procedures with authorities to deploy E2EE for personal conversations. VnReview reports the same in the context of the regulator's terms review. — [Zalo Help terms FAQ Q2](https://help.zalo.me/huong-dan/chuyen-muc/quan-ly-tai-khoan-zalo/tai-khoan/cac-van-de-thuong-duoc-quan-tam-ve-dieu-khoan-su-dung/); [VnReview](https://vnreview.vn/threads/zalo-len-tieng-tran-an-nguoi-dung-ve-quyen-rieng-tu-bo-cong-thuong-yeu-cau-khong-ep-buoc-dong-thuan.76817/latest)
- **Recall/edit/reactions:** recall ("Thu hồi") leaves a "Tin nhắn đã được thu hồi" marker visible to recipients. Edit is implemented as recall-then-retype (pencil icon on the recalled message); one guide says there is no official edit-without-recall. Reactions (heart and others) exist, and third-party APIs add reactions to a specific message. No launch years found. — [FPT Shop](https://fptshop.com.vn/tin-tuc/thu-thuat/cach-sua-tin-nhan-tren-zalo-khong-can-thu-hoi-187393); [Thegioididong](https://www.thegioididong.com/tin-tuc/cach-sua-tin-nhan-da-gui-tren-zalo-1529791); [Mytour](https://mytour.vn/en/blog/bai-viet/express-your-emotions-freely-while-messaging-on-zalo-by-using-the-heart-reaction-feature.html)

### Inferences
- [inferred] "Server is a relay with expiry, devices are the archive" directly explains a PC that may start empty and backfill from the phone. The server may simply no longer hold the history, so the phone is the only full copy unless the user pays for zCloud.
- [inferred] Decree 53's 24-month retention applies on a storage request, and the meaning of "store in Vietnam" is ambiguous. Combined with Decree 13 / PDP Law scrutiny, this gives VNG a compliance and cost reason to minimise long-lived server-side message content. E2EE (if deployed) would further reduce what the server can read. Published sources don't say this was the motive.
- [inferred] E2EE deployment depends on regulators, so the client must carry both E2EE and non-E2EE send paths side by side (matches the conditional `MSG_E2EE` branch noted in the prior note). That dual-path complexity is one more reason the client avoids cross-table transactions spanning both flows.
- [inferred] Recall as a soft marker, and edit as recall-plus-new-message, fit an eventually consistent, append-mostly local store. Updates are new events applied later, not in-place transactional rewrites.
- [inferred] A per-conversation encrypted file lets the client hand a single conversation's media and messages to zCloud migration, export it, or delete it without touching other conversations.

### Gaps
- No official launch dates found for Zalo PC (Windows/macOS) or Zalo Web, for reactions, or for recall.
- No official date or scope (group size limit, default-on, platforms) for E2EE in groups. The FAQ vs whitepaper discrepancy is unresolved (see the prior note).
- No official server retention duration for undelivered or delivered messages.
- No primary text of the fine decision retrieved. Fine amounts conflict across outlets.
- Did not retrieve Decree 13/2023 or Decree 53/2022 primary texts. Summaries come from law firms and the US ITA.

## 4. Engineering signals from VNG/Zalo

### Takeaway
Public engineering disclosures are old (2013-era) and server-side. They describe a C++/Java stack with a custom binary socket protocol, user-sharded connection servers and relay storage, which fits "socket for push, relay then expire". Nothing public and current describes the desktop client's storage or sync design.

### Cited Findings
- "Inside Zalo" (VN Mobile Day 2013, Thanh Dao, VNG): messaging/socket server plus separate upload/download services, a C++ core with Java business services, user-sharded connection servers, relay storage and persistent caching. — [SlideShare](https://www.slideshare.net/slideshow/inside-zalo-developing-a-mobile-messenger-for-the-audience-of-millions-vn-mobile-day-2013/21489528)
- "Zalo Real-time System: Architecture & Experience" (Nguyen Quang Nam, date unverified): layered stack, ZaCommServer on epoll/libevent, binary connection protocol, PostgreSQL/MySQL plus internal storage services. — [SlideShare](https://www.slideshare.net/slideshow/experience-lessons-from-architecture-of-zalo-real-time-system/24563016)
- E2EE whitepaper (Apr 2022) is the most recent official technical document found. — [Zalo E2EE Whitepaper](https://res-zalo.zadn.vn/help/0620_E2EE_Whitepaper.pdf)
- Independent: a JKIISC Aug 2026 paper reverse-engineers Zalo PC artifacts on Windows/macOS (abstract only), and a Sep 2026 single-author write-up covers Desktop V2 backup export. — [DOI 10.13089/JKIISC.2026.36.4.1477](https://doi.org/10.13089/JKIISC.2026.36.4.1477); [imtien.com](https://imtien.com/software-development/decrypting-zalo-desktop-backups/)

### Inferences
- [inferred] "Relay storage" and separate upload/download services (2013) foreshadow today's split: sends and media go through HTTP endpoints, and the persistent socket delivers pushes. The current client's HTTP POST send plus WebSocket receive is consistent with a long-standing architecture, not an accident.

### Gaps
- No Zalo Tech blog, Viblo or Medium post, or 2024 to 2026 conference talk on Zalo's current messaging or desktop architecture was found within this search budget. Job postings were not searched.

## 5. Peer comparison (one line each)

### Takeaway
Zalo sits between WhatsApp/LINE (phone-primary, server as relay, history copied from the phone) and Telegram (server-side cloud history). Its model is closest to LINE and pre-2021 WhatsApp, with WeChat-style explicit phone↔PC migration and a paid cloud tier added on top.

### Cited Findings
- **WhatsApp Desktop (multi-device, 2021):** up to 4 companion devices work without the phone online. On linking, the phone encrypts a bundle of recent history and sends it to the companion, which then reads from its own local DB. The server doesn't keep messages after delivery. Senders fan out per device; groups use Sender Keys. — [Meta Engineering](https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/)
- **Telegram Desktop:** a "cloud-based messenger with seamless sync". Cloud chats are stored encrypted on multiple data centres and accessible from any device. Secret (E2EE) chats are device-specific and lost on logout. — [Telegram FAQ](https://telegram.org/faq)
- **LINE PC:** a secondary-source guide says past chat history does not sync between phone and PC, and server-stored data is time-limited, so expired data won't sync. Official LINE help only offers generic troubleshooting. — [Appllio](https://appllio.com/line-talk-synchronize-with-pc); [LINE Help](https://help-o.line.me/line/smartphone/categoryId/20009995/3/pc?lang=en)
- **WeChat PC:** history moves between phone and PC through an explicit "Migrate and Backup" flow over the same Wi-Fi, not via server history. — [WeChat Help](https://cs.help.wechat.com/hc/en-us/articles/11917889397775-How-to-Backup-Restore-WeChat-Chat-History-on-Windows-Mac)
- **Messenger:** not researched in this pass (see Gaps).

### Inferences
- [inferred] Zalo's "PC starts empty plus phone-sourced gap sync" matches WhatsApp's history bundle and WeChat's migration. Telegram can offer instant full history on a new PC only because it pays to store everything server-side. That is the trade-off Zalo declined and now monetises via zCloud.
- [inferred] Every phone-primary peer accepts a PC history that is incomplete or eventually consistent. Zalo's loose cross-table consistency and a cursor that advances past failed batches (favouring liveness over completeness, with the phone or zCloud as recovery path) follow the same philosophy.

### Gaps
- Messenger's (E2EE-by-default since Dec 2023) desktop history model was not sourced.
- No official LINE statement on PC history limits was retrieved. The LINE line rests on a secondary source.

## 6. Mapping: business facts → Zalo PC technical choices

### Takeaway
Most of the client's choices trace to four forces. First, very high message volume on a cost-constrained company. Second, a phone-primary, device-resident history model with paid cloud. Third, variable networks and modest PCs. Fourth, a regulatory environment that makes server-held content a liability and gates E2EE. Every mapping below is an inference built on the sourced facts in §§1–5.

### Cited Findings
- (See source citations in §§1–5; this section only maps them.)

### Inferences
| Technical choice | Plausible driver(s) | Basis |
|---|---|---|
| Optimistic send; temp row saved in parallel, not awaited | Instant feel for 80M users and about 2.1B msgs/day; flaky Wi-Fi/tethering; slow disks on office PCs | §1 volume, §2 network/devices [inferred] |
| HTTP POST send + WebSocket push receive | Stateless, load-balanced, retryable sends at scale; long-standing split of relay/upload services and socket servers (2013 slides); send survives socket reconnects | §1, §4 [inferred] |
| Loose consistency across message / conversation / unread / media tables | Local store is a cache of a phone/zCloud-backed truth; dual E2EE and plain paths; write throughput in 1,000-member communities matters more than atomicity | §2, §3, §1 [inferred] |
| One encrypted SQLite file per conversation | Small DBs on modest PCs; per-conversation delete/export/zCloud migration; contains damage; local at-rest protection consistent with privacy scrutiny under Decree 13 / PDP Law | §2, §3 [inferred] |
| Phone as history source; PC may start empty | Official model: the server is a relay and its copies expire; the phone holds the archive; zCloud (paid, set up on the phone) is the only server archive; free quota cut to 500 MB in 2024; regulatory and cost reasons to keep little server-side content | §3 [sourced model; motive inferred] |
| E2EE for 1:1 and groups | 2022 Signal-based protocol; privacy backlash over 2025–26 terms; deployment gated by regulator permission, so client keeps both paths | §3 [sourced design; rollout unresolved] |
| Delivered/seen receipts in 1:1 and groups | Product expectation in a chat-centric work and government culture (OA, office groups); receipts are cheap events over the existing socket | §1 [inferred; no source on receipt design] |
| Reactions aggregated per message, cached in memory, timer flush | Large groups produce reaction bursts; batching reduces SQLite writes on low-end PCs and server calls | §1 group sizes, §2 devices [inferred] |
| Cursor advances even when a batch fails | Liveness over completeness: phone/zCloud backfill and gap sync can recover later; a stuck cursor would block all new messages for a user on a flaky network | §2, §3, §5 [inferred] |

### Gaps
- No public Zalo statement explains any of these client choices directly. The mapping is reasoned from business, product and regulatory facts and should be presented as such.
