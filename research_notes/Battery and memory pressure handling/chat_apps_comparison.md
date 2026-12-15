# How desktop chat apps handle low battery, power saving and memory pressure for animated content (state as of 13 Dec 2026)

Evidence tags used on every finding: **[SRC]** = read in source code, **[DOC]** = official help/docs/vendor blog, **[CHG]** = changelog/release notes, **[NEWS]** = tech-press report quoting the vendor (secondary), **[FORUM]** = user report or community post, **[LOCAL]** = our own earlier research notes (which themselves cite source or binary evidence), **[TOOL]** = read through the WebFetch summariser (fetched the raw file, but I did not see the full text, so wording is the summariser's). Source URLs are given per finding. "tdesktop" = Telegram Desktop (C++/Qt), local clone `~/Desktop/Onboarding_Project/tdesktop-v7.4.4` at tag v7.4.4, commit bf4f714.

## 1. Telegram Desktop: the "Battery and Animations" / Power Saving system

### Takeaway
tdesktop has a real, source-verified power-saving system: 11 per-category flags, plus an automatic "Save Power on Low Battery" switch that forces **all** flags on when the OS reports battery saver / low-power mode. It has **no battery-percentage setting of its own on Desktop**; the percentage threshold lives in the OS (Windows/macOS/GNOME) on desktop, and in the app itself only on Android. Recovery is immediate and automatic when the OS state flips back, and the user's own saved flags are untouched while the force is active.

### Cited Findings
**Settings surface**
- Settings entry "Battery and Animations" (`lng_settings_power_menu`), box title "Power Usage", subtitle "Power saving options" — [SRC] [settings_main.cpp#L451-L457](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/settings/sections/settings_main.cpp), [lang.strings](https://raw.githubusercontent.com/telegramdesktop/tdesktop/v7.4.4/Telegram/Resources/langs/lang.strings) [TOOL]. Local file: `tdesktop-v7.4.4/Telegram/SourceFiles/settings/sections/settings_main.cpp:451`.
- Eleven independent checkboxes, grouped in the UI (English labels from `lang.strings`): *Animated Stickers* → "Autoplay in panel" (kStickersPanel), "Autoplay in chat" (kStickersChat); *Animated Emoji* → "Autoplay in panel" (kEmojiPanel), "Autoplay in reactions menu" (kEmojiReactions), "Autoplay in messages" (kEmojiChat), "Autoplay in premium status" (kEmojiStatus); *Animations in Chats* → "Wallpaper rotation" (kChatBackground), "Animated spoiler effect" (kChatSpoiler), "Effects in messages" (kChatEffects); *Animations in Calls* (kCalls); *Interface animations* (kAnimations) — [SRC] [power_saving.h#L12-L26](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/ui/power_saving.h), [settings_power_saving.cpp#L138-L189](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/settings/settings_power_saving.cpp). Verified locally in `ui/power_saving.h` and `settings/settings_power_saving.cpp`.
- Flags are stored as one bitmask in the settings file (`dbiPowerSaving`), written from `PowerSaving::Current()` and restored with `PowerSaving::Set(...)` on start. The checkboxes in the box show `kAll & ~Current()` (checked = animation ON). Default `Data` = 0, i.e. nothing is saved/disabled — [SRC] [storage_settings_scheme.cpp#L237-L245](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/storage/details/storage_settings_scheme.cpp), [localstorage.cpp#L479-L492](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/storage/localstorage.cpp), [power_saving.cpp](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/ui/power_saving.cpp).

**Automatic trigger**
- The automatic option is only shown if the platform can report a battery-saving state (`batterySaving.has_value()`). Label: "Save Power on Low Battery"; helper text: "Automatically disable all animations when your laptop is in a battery saving mode." While active, the checkboxes are greyed out with "Please turn off Save Power on Low Battery to change these settings." — [SRC] [settings_power_saving.cpp#L60-L145](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/settings/settings_power_saving.cpp), [lang.strings](https://raw.githubusercontent.com/telegramdesktop/tdesktop/v7.4.4/Telegram/Resources/langs/lang.strings) [TOOL].
- Wiring: `rpl::combine(_batterySaving->value(), settings().ignoreBatterySavingValue())` → `PowerSaving::SetForceAll(saving && !ignore)`. `SetForceAll(true)` makes `On(flag)` return true for **every** flag and calls `anim::SetDisabled(...)`; when the OS state clears, `SetForceAll(false)` restores the user's saved flags. `ignoreBatterySaving` defaults to false, so the auto behaviour is on by default where supported — [SRC] [application.cpp#L365-L370](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/core/application.cpp), [power_saving.cpp#L19-L46](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/ui/power_saving.cpp), [core_settings.h#L910-L917,L1180](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/core/core_settings.h).
- Saving in the box while battery-saver is on: the flag bitmask is **not** overwritten (`if (ignore || !batterySaving.value_or(false)) Set(...)`), only the ignore preference is saved — [SRC] [settings_power_saving.cpp#L117-L128](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/settings/settings_power_saving.cpp).

**Battery detection per OS (lib_base `base::BatterySaving`, wrapper polls `_helper->enabled()` on change callback)**
- Windows: registers a message-only window with `RegisterPowerSettingNotification(..., GUID_POWER_SAVING_STATUS, ...)`; on `WM_POWERBROADCAST` re-reads `GetSystemPowerStatus`. Returns "unknown" (nullopt) if `BatteryFlag & 128` (no system battery); otherwise enabled = `SystemStatusFlag == 1` (Windows Battery Saver is on). **No percentage in the app**; Windows' own Battery Saver threshold (user configurable in Settings) decides — [SRC] [base_battery_saving_win.cpp](https://raw.githubusercontent.com/desktop-app/lib_base/master/base/platform/win/base_battery_saving_win.cpp) [TOOL], [base_battery_saving.cpp](https://raw.githubusercontent.com/desktop-app/lib_base/master/base/battery_saving.cpp) [TOOL].
- macOS: enabled if `NSProcessInfo.isLowPowerModeEnabled` (macOS 12+); else, if there is no draining internal battery → false; else if thermal state is `NSProcessInfoThermalStateCritical` → true; else `state.low`, computed from IOKit as `currentCapacity / maxCapacity <= kIOPSLowWarnLevelKey / 100` (the OS "low warning" level, typically ~20% — the 20% figure is my recollection, not read in source). Subscribes to `NSProcessInfoPowerStateDidChangeNotification`, `NSProcessInfoThermalStateDidChangeNotification` and an IOPS run-loop source — [SRC] [base_battery_saving_mac.mm](https://raw.githubusercontent.com/desktop-app/lib_base/master/base/platform/mac/base_battery_saving_mac.mm) [TOOL].
- Linux: if `/sys/class/power_supply` is empty → unsupported (nullopt, so the toggle is hidden on desktops). Otherwise uses GLib `GPowerProfileMonitor` (loaded via `dlsym`, needs glib ≥ 2.70): `g_power_profile_monitor_get_power_saver_enabled` and signal `notify::power-saver-enabled`. That is the "Power Saver" profile (GNOME/power-profiles-daemon style), not a battery percentage — [SRC] [base_battery_saving_linux.cpp](https://raw.githubusercontent.com/desktop-app/lib_base/master/base/platform/linux/base_battery_saving_linux.cpp) [TOOL].
- Changelog: "New 'Battery and Animations' settings section" and "'Save Power on Low Battery' option for laptops" in 4.6.6 beta (01.03.23); 4.7 (19.03.23): "You can disable all resource-intensive animations and animated stickers and emoji. Power saving mode turns on automatically based on system battery saving settings." — [CHG] [changelog.txt lines ~1802-1806, 1857-1861](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/changelog.txt) (local: `tdesktop-v7.4.4/changelog.txt`).

**What each flag degrades (call sites in 7.4.4)**
- kStickersChat / kEmojiChat: `history_view_sticker.cpp` L113, L321-322, L639 — pauses animated stickers / animated emoji in messages (flag chosen by sticker-vs-emoji type), and skips the premium sticker full-screen effect when On(kStickersChat). kEmojiChat also pauses custom-emoji in message text, dialogs list, message field, and custom-emoji **reaction pills** (`history_view_reactions.cpp#L867`, `history_widget.cpp#L11671`, `dialogs_layout.cpp`). — [SRC] files in `tdesktop-v7.4.4/Telegram/SourceFiles/history/...`.
- kStickersPanel / kEmojiPanel / kEmojiReactions: pauses autoplay in the sticker panel, emoji panel, and the reaction picker grid (`emoji_list_widget.cpp#L4286-L4293` returns kEmojiReactions only for `Mode::FullReactions/RecentReactions`) — [SRC].
- kChatBackground: stops animated wallpaper rotation (`history_widget.cpp#L4745`, `chat_theme.cpp#L733`); kChatSpoiler: stops the animated spoiler particles; kEmojiStatus: premium status emoji; kCalls: call animations; kChatEffects: message effects (`history_view_emoji_interactions.cpp#L172-L178` — `playEffectOnRead` skipped when On) — [SRC].
- kAnimations ("Interface animations"): `anim::SetDisabled(On(kAnimations))` — **all** `Ui::Animations::Simple` transitions jump to their end value, and `Ui::AnimatedIcon::animate` becomes a no-op. This is the only flag that stops a *received or sent reaction burst* (the fly + "around" Lottie); "Effects in messages", "Autoplay in chat" and "Autoplay in reactions menu" do not gate it — [SRC] [power_saving.cpp#L19-L46](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/ui/power_saving.cpp), [animated_icon.cpp#L313-L315](https://github.com/desktop-app/lib_ui/blob/caaa3f1e/ui/animated_icon.cpp#L313-L315); detailed in [LOCAL] `research_notes/Telegram reaction animation under load/tdesktop.md` section 4 and `research_notes/2026-11-19-telegram-desktop/reaction-animation-engine.md` ("Power saving and reduced motion").
- Paused ≠ stopped decoding: `kStickersChat` etc. show the first static frame; there is no memory-release step on flag change in what I read (not verified end to end).

**Memory caps on Lottie/frame caches (tdesktop)**
- Rendered sticker frames: for Lottie stickers/emoji the **disk** cache (`session->data().cacheBigFile()`) is used, keyed per size tag; stickers whose box area exceeds `kDontCacheLottieAfterArea = 512 * 512` are not cached — [SRC] [stickers_lottie.cpp#L32,L85](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/chat_helpers/stickers_lottie.cpp).
- lib_lottie bounds hostile files: `kMaxFileSize = 2 * 1024 * 1024` (2 MiB) in `lottie_common.h`; frame-count/size bounds (`kMaxFramesCount`, `kMaxSize`) in `lottie_frame_generator.cpp` per [LOCAL] note — [SRC] [lottie_common.h](https://raw.githubusercontent.com/desktop-app/lib_lottie/master/lottie/lottie_common.h) [TOOL].
- Reaction bursts: no rendered-frame cache and no cap on concurrent bursts; only one `_current` + one `_preloaded` frame per `AnimatedIcon`; 60 fps assets halved to 30 fps; tlottie CPU renderer on `crl::async` pool — [LOCAL] `Telegram reaction animation under load/tdesktop.md` section 4 (cites [reaction_fly_animation.cpp](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/ui/effects/reaction_fly_animation.cpp), [lottie_frame_generator.cpp#L18-L41](https://github.com/desktop-app/lib_lottie/blob/fbb922c/lottie/lottie_frame_generator.cpp#L18-L41)).
- Concurrency cap exists only for animated-emoji interactions/message effects: `kMaxPlays = 5`, `kMaxPlaysWithSmallDelay = 3` — [SRC] [history_view_emoji_interactions.cpp#L32-L33](https://github.com/telegramdesktop/tdesktop/blob/v7.4.4/Telegram/SourceFiles/history/view/history_view_emoji_interactions.cpp) (verified locally).
- Media disk cache default 1 GiB / 31 days, LRU — [LOCAL] `2026-11-19-telegram-desktop-reverse-engineering.md` ("Local storage"). Telegram Desktop keeps no message history on disk, so there is no DB-side memory trade-off.
- Changelog 4.7: "Improve memory usage for custom emoji." — [CHG] changelog.txt line ~1815.
- I found **no memory-pressure trigger** (no `lowMemory`/RSS check) in the power-saving path: `PowerSaving` is driven only by the user's flags and OS battery saver (`grep` for ForceAll/Set shows only `application.cpp`, the settings box and storage).

### Inferences
- The tdesktop design is "OS battery-saver state ⇒ everything off, boolean, no hysteresis, no degraded middle tier". Recovery = the same boolean flipping back; it is free of flapping because the OS owns the threshold and hysteresis.
- Because the force override never touches the saved flags, a "forced" layer separate from "user" layer (`ForceAll` vs `Data`) is the pattern to copy if we want auto-degrade without losing the user's choices.
- On Desktop, "low battery" for Windows/Linux means "user enabled Battery Saver / Power Saver", not a percent; only macOS adds its own low-warn-level and critical-thermal heuristics.

### Gaps
- Exact Windows Battery Saver default percentage is an OS fact; I did not source it here.
- Did not read tdesktop's `lib_lottie/details/lottie_frame_provider_*` or `lottie_multi_player` constants (frame-cache counts, memory budgets) — fetches of those paths failed or were not attempted; the `.../lottie_frame_renderer.cpp` URL returned 404.
- No official tdesktop doc page found describing the feature beyond the Telegram blog and in-app strings.

## 2. Telegram Android / iOS / macOS / Web (mobile and sibling clients, for comparison)

### Takeaway
On Android the app itself implements a battery-**percentage** trigger plus three performance-class presets; the official blog confirms the percentage trigger and per-feature toggles but gives no numbers. Desktop's OS-delegation is a deliberate difference, not a missing feature.

### Cited Findings
- Official blog "Power Saving Mode and More" (March 2023): mode can "automatically turn on when your battery reaches a certain percent"; individual toggles for autoplay, animations and effects under Settings > Power Saving; Android defaults tuned after testing "more than 200 device types"; on iOS it can also limit background updates (and warns the app will show "Updating…" more) — [DOC] [telegram.org/blog/power-saving](https://telegram.org/blog/power-saving). The blog does not mention Desktop. TechCrunch lists toggles: auto-playing videos, GIFs, sticker animations, emoji animations, interface effects, preloading media, background updates (iOS) — [NEWS] [TechCrunch 9 Mar 2023](https://techcrunch.com/2023/03/09/telegram-introduces-a-power-saving-mode-for-battery-preservation).
- Android source `LiteMode.java`: flags include animated stickers (keyboard/chat), animated emoji (keyboard/reactions/chat, premium and non-premium split), chat background, forum two-column, spoiler, blur, calls animations, autoplay videos, autoplay GIFs, chat scale, "thanos", particles, liquid glass. Presets: `PRESET_LOW`, `PRESET_MEDIUM`, `PRESET_HIGH`, `PRESET_POWER_SAVER = 0` (all off). Default preset chosen by device performance class (LOW→PRESET_LOW, AVERAGE→PRESET_MEDIUM, else HIGH); presets can be overridden by remote config key `settings_mask` — [SRC][TOOL] [LiteMode.java](https://raw.githubusercontent.com/DrKLO/Telegram/master/TMessagesProj/src/main/java/org/telegram/messenger/LiteMode.java).
- Android trigger: `powerSaverLevel >= 100 || (batteryLevel >= 0 && batteryLevel <= powerSaverLevel)`; stored under `lite_mode_battery_level`; threshold 0 disables; fallback thresholds `BATTERY_LOW/MEDIUM/HIGH` are 10 (%), overridable by remote `battery_low`; battery level read from sticky `ACTION_BATTERY_CHANGED` and a 60 s background query. When applied, the effective flags are `PRESET_POWER_SAVER` (0, everything off). `PowerManager.isPowerSaveMode` is **not** consulted, and no RAM check in this file — [SRC][TOOL] same file.
- MacRumors: the separate native "Telegram for macOS" (Swift) app got power saving in version 9.4.1 (March 2023) — a different codebase from tdesktop — [NEWS] [MacRumors](https://www.macrumors.com/2023/03/01/telegram-mac-power-saving-mode/) (snippet only; not fetched).
- Telegram Web A "Lite mode": keys `effects`, `effects_reactions`, `effects_premiumstickers`, `effects_emoji`, `stickers_chat`, `animations`, `motion`, `all`; defaults false (all on); I found no automatic low-battery downgrade in what I read — [LOCAL] `Telegram reaction animation under load/telegram-web-and-api.md` lines ~198-208 (cites Web A source).

### Inferences
- Android's model (preset by device class + battery % threshold + remote override) is the closest published example of "tiered presets + remote override"; tdesktop is binary.
- Both clients treat power saving as a per-feature mask evaluated at the draw site (`On(flag)`), not as a global renderer shutdown.

### Gaps
- iOS threshold UI and defaults not found (blog silent; iOS source not read).
- Telegram 9.x-specific changes (post-2023) to power saving: I found none in 2026 blog snippets (blog lists updates through 25 Aug 2026 but snippets showed no power-saving items).
- Android numbers rely on a summariser's read of one file; re-read `LiteMode.java` directly before quoting the "10" thresholds.

## 3. Zalo PC (reference design)

### Takeaway
Confirmed from our own Zalo PC 26.12.10 analysis: Zalo measures RAM/CPU for telemetry and has the hooks, but does **not** throttle, tier or degrade animation on battery or memory pressure. Its only adaptive throttle is for network errors in the image pool.

### Cited Findings
- No device tiers for CPU or RAM; never reads `navigator.deviceMemory` (only Sentry attributes). Pool sizes are fixed code defaults that the server can override per key (remote config) — [LOCAL] `research_notes/2026-12-09-zalo-resource-sizing.md` (Zalo PC 26.12.10, macOS, `app.asar` read); see also `2026-12-09-zalo-remote-config.md`.
- RAM/cores are **measured, not used**: `OSMetrics.recordTotalRamAndCpuCore()` buckets RAM (≤4/8/16/32/128 GB) and cores and sends them as QoS commands (flag `record_total_ram_and_cpu_core`); `process.getHeapStatistics()`/`getProcessMemory()` feed metric schemas — analytics only — [LOCAL] same note.
- The one live load check (disk-usage scanner): `cpu >= full_disk_check.high_cpu || full_disk_check.high_mem` — thresholds are not in code defaults, so the branch never fires; both branches run the same scan (at most a log line) — [LOCAL] same note.
- Not used anywhere: Compute Pressure API, `os.loadavg()`, `process.getSystemMemoryInfo()`, battery state. `powerMonitor` drives only the Sentry ANR watchdog and auto-restart/usage tracking on lock/unlock/suspend/resume, not throttling; thermal state appears only as a Sentry attribute name — [LOCAL] same note.
- Only adaptive throttle: image check/preload pool drops 6→3 when >18 of the last 20 checks are NotReady/NoService/Timeout (network health, recomputed every 200 ms) — [LOCAL] same note.
- Other Zalo notes (`zalo-pc-db-guide.md`, `zalo-reliability.md`, `zalo-pc-decisions-tradeoffs.md`, `zalo-receive-verification.md`, `zalo-timestamps-and-regions.md`) match the grep for "memory" but are about DB/reliability, not animation resource policy; I did not find battery or memory-pressure handling in them (grep hit only; not read in full).

### Inferences
- "Zalo copies nothing" here: any battery or memory degrade we add goes beyond Zalo PC and cannot be justified as "copy Zalo"; the closest evidence-backed precedent is Telegram's `PowerSaving` flags.

### Gaps
- The "auto-restart" that Zalo's `powerMonitor` drives is mentioned in one line of the local note only; I did not verify what it restarts or whether it is memory-triggered.
- Zalo Android/iOS and Zalo's web client not examined.

## 4. Slack, Discord, Microsoft Teams, WhatsApp, Signal, Messenger

### Takeaway
None of these has a Telegram-style battery auto-trigger for animated content that I could find documented. They offer (a) a manual or OS-synced "reduce/stop animation" switch (Slack, Discord, Signal-via-Chromium at best), (b) a hardware-acceleration toggle or launch flag, and (c) memory handling at the architecture level: Slack's minimal client for background workspaces, Discord's experimental auto-restart at >4 GB, Teams' resource-triggered "Efficiency mode" that degrades video and startup rather than animations.

### Cited Findings
**Slack**
- Desktop setting: Preferences > Accessibility > "Other display options" > "Automatically play animations in Slack" (covers custom emoji and GIFs); can also collapse an individual animated image; iOS has "Allow animated images" with "Sync with iOS"; Android "Allow animated images & emoji". The help page does not mention OS reduced-motion for desktop — [DOC] [Slack Help: Manage animated images and emoji](https://slack.com/intl/en-gb/help/articles/228023907-Manage-animated-images-and-emoji).
- Memory: Slack's engineering post describes a "minimal client" (one ~1,200-line unminified JS file) that replaces the full web client for workspaces not recently viewed; the desktop app swaps between minimal and full by usage frequency and time since last check, unloading rarely used teams after inactivity. Single full team client ≈130 MB (p10) to 960 MB (p99); 36% of users are in more than one team, 5% in five or more. Server took over mention/notification calculations so the minimal client could poll — [DOC] [Slack Engineering: Reducing Slack's memory footprint](https://slack.engineering/reducing-slacks-memory-footprint/) (2017 era). The 2019 rebuild claims up to 50% less memory and 33% faster launch by sharing the Electron process across workspaces — [DOC/NEWS] [Slack Engineering: Rebuilding Slack on the desktop](https://slack.engineering/rebuilding-slack-on-the-desktop/), [TechCrunch 22 Jul 2019](https://techcrunch.com/2019/07/22/slack-speeds-up-its-web-and-desktop-client) (search snippets; the rebuild post itself not fetched).
- No Slack-published hardware-acceleration or battery-triggered behaviour found (searches returned only Discord pages for that).

**Discord**
- Official help: Reduced Motion reduces animation in-app regardless of system config; desktop has "Sync with Device Settings" tying it to the OS; Reduced Motion also stops GIF/animated-avatar playback even if autoplay is on (user complaints ask for decoupling; no confirmed fix) — [DOC][FORUM] [Discord help article 360040613412](https://support.discord.com/hc/en-us/articles/360040613412) (fetch returned 403; wording via search summary), [Discord community: separate autoplay from reduced motion](https://support.discord.com/hc/da/community/posts/360051182913-Make-autoplaying-gifs-separate-from-reduced-motion-setting), [allthings.how guide](https://allthings.how/how-to-fix-discord-gifs-not-playing-or-loading/).
- Hardware acceleration toggle exists in app settings; advice to toggle it for frozen GIFs comes from third-party guides, no official source found — [FORUM/NEWS] same guides.
- Memory (Dec 2025): a Discord employee posted that they are "testing a restart when memory exceeds 4GB (normal usage is <1GB)"; reported conditions: app running >1 h, idle ≥30 min, no voice/video call, at most once per 24 h; drafts and open channels preserved; Windows app; described as "temporary relief", with "9+ memory issues" fixed and ~5% lower p95 memory. Primary post is on r/discordapp (I could not open it) — [NEWS] [Windows Latest 6 Dec 2025](https://www.windowslatest.com/2025/12/06/discord-admits-its-windows-11-app-is-a-resource-hog-tests-auto-restart-when-ram-usage-exceeds-4gb), [AlternativeTo 11 Dec 2025](https://alternativeto.net/news/2025/12/discord-admits-excessive-ram-usage-on-windows-app-and-tests-auto-restarts-as-temporary-fix), primary: [old.reddit.com thread](https://old.reddit.com/r/discordapp/comments/1pej7l7/restart_on_excessive_memory_usage_experiment/). Conflicting detail: one outlet says only "idle ≥30 min or not in a call" vs the AlternativeTo "all three conditions" — treat exact conditions as unconfirmed. Whether it shipped to everyone is unconfirmed.
- Sept 2026: Windows Latest reports an unannounced, data-mined "Game Mode" (toggle "Reduce Discord's CPU and GPU usage while a game is running") that cuts animations and visual effects when a game is detected; and an Electron 42 upgrade that cut median CPU ~17% but raised median memory ~4%; "Discord's quote: 'More resources for gaming, where they belong.'" It states Game Mode does not address RAM — [NEWS] [Windows Latest 27 Sep 2026](https://www.windowslatest.com/2026/09/27/electron-is-one-of-windows-11s-biggest-ram-offenders-and-discords-game-mode-doesnt-fix-it/). Not officially announced per the article; treat as unconfirmed rumour of a feature, since it was data-mined.

**Microsoft Teams (new Teams, WebView2)**
- Efficiency mode (Message Center MC1287373, roadmap 560055; GA from late May 2026, rollout to complete by end of July 2026): for hardware-constrained devices; dynamically lowers outgoing camera resolution, launches without a pre-selected chat and shows a static image in the message pane, adds a title-bar indicator; Windows and Mac desktop; on by default on eligible devices; opt-out under Settings > General "Never use efficiency mode" — [DOC] [MC1287373 archive](https://mc.merill.net/message/MC1287373) (page did not state triggers or thresholds).
- Triggers per press: auto on slower/legacy CPUs and ≤8 GB RAM; modes "Use only when resources are low (Default)", "Never use efficiency mode", "Always use efficiency mode"; Microsoft: reduces "processor, memory and network usage"; launch up to 20% faster; prefers audio over camera on CPU-constrained PCs. An author on a 32 GB machine saw it activate "only when it detects that my PC is low on free resources". No numeric thresholds published; no mention of animations/GIFs, battery state, or recovery rules — [NEWS] [Windows Latest 16 Jun 2026](https://www.windowslatest.com/2026/06/16/microsoft-teams-efficiency-mode-reduces-ram-usage-for-windows-and-macos-after-years-of-bloat-complaints/), [Windows Latest 1 Nov 2026](https://www.windowslatest.com/2026/11/01/give-teams-enough-ram-or-look-worse-in-meetings-microsoft-warns-as-it-still-wont-swap-its-webview-code-for-a-native-windows-app-written-in-winui/). Press describes the feature as "still being worked on" and says MC dates slipped.
- Older Microsoft engineering post (Feb 2022, updated Aug 2022): up to 50% lower power in heavy video meetings via GPU/native image transfer, camera pipeline changes, combined video rendering — video-centric; nothing on animations, battery trigger, GIFs or background tabs — [DOC] [Microsoft Tech Community](https://techcommunity.microsoft.com/t5/microsoft-teams-blog/microsoft-teams-performance-improvements-reduce-power/ba-p/3139910).
- Hardware acceleration: forum answer says a WebView2 `--disable-gpu` workaround is unsupported and may be removed — [DOC] [Microsoft Q&A](https://learn.microsoft.com/en-us/answers/questions/4417715/how-to-disable-gpu-hardware-acceleration-in-the-ne).

**WhatsApp Desktop**
- No documented desktop battery/memory behaviour or animation toggle found. Mobile has (beta-then-rolled-out) Animation controls under Settings > Chats for emoji, stickers and GIFs, with static previews tap-to-play, pitched as reducing battery and data use — [NEWS] [iGeeksBlog](https://www.igeeksblog.com/whatsapp-ios-animation-controls), [GSMArena](https://www.gsmarena.com/newscomm-58429.php) (snippets only, not fetched).

**Signal Desktop**
- Official troubleshooting: launching with `--disable-gpu` disables hardware acceleration for graphics issues — [DOC] [Signal Support](https://support.signal.org/hc/en-us/articles/4803210551706-Troubleshooting-graphics-issues-for-Signal-Desktop). I found no Signal Desktop reduced-motion, GIF-autoplay or battery behaviour documented; whether Signal's Chromium renderer honours OS reduced-motion was not established.

**Messenger Desktop**
- Meta shut down the standalone Messenger desktop apps for Windows and macOS on 15 Dec 2025 (Windows app had already become a PWA in Sept 2024), redirecting users to facebook.com/messenger on the web; so there is no current desktop client to compare (older behaviour not researched) — [NEWS] [TechCrunch 15 Dec 2025](https://techcrunch.com/2025/12/15/facebook-messengers-desktop-app-is-no-more/), [TechCrunch 16 Oct 2025](https://techcrunch.com/2025/10/16/meta-to-shut-down-messenger-desktop-apps-for-mac-and-windows/). One outlet says 14 Dec for Windows; majority say 15 Dec.

### Inferences
- Among the apps I could verify, Telegram Desktop is the only one with a documented, source-level OS-battery-saver auto-degrade of animated content on desktop.
- Discord's and Teams' "automatic" responses (restart at >4 GB; efficiency mode on low resources) are resource-pressure-triggered but target **memory/CPU/video**, not animated stickers or reactions.
- Slack's approach is "stop loading what is not in view" (unload workspaces), which parallels viewport-gated animation more than battery logic.

### Gaps
- Slack, Discord, WhatsApp, Signal desktop: no source-code-level evidence (closed source or not read). Discord help article was not directly readable (403).
- Exact Discord auto-restart conditions, whether it shipped, and the primary Reddit post: not verified.
- Teams: no published numeric thresholds for "resources are low"; recovery behaviour not documented.
- WhatsApp Desktop and Signal Desktop reduced-motion behaviour: not found.
- Messenger desktop pre-shutdown behaviour: not researched (client discontinued).

## 5. Electron and renderer memory: engineering posts, power APIs, restart policy

### Takeaway
Electron exposes battery/thermal state events but **no low-power-mode/battery-saver API**, so an Electron app that wants Telegram-style auto-degrade must build it from `isOnBatteryPower()`/`on-battery` and, on macOS, `thermal-state-change`. Published precedents for memory control are architectural (Slack) or blunt (Discord's restart experiment); I found no first-party Electron guidance on restarting renderers.

### Cited Findings
- Electron `powerMonitor`: events `on-ac` / `on-battery` (macOS, Windows), `thermal-state-change` (macOS; `unknown/nominal/fair/serious/critical`), `speed-limit-change` (macOS, Windows), `lock-screen`/`unlock-screen`, `suspend`/`resume`, `shutdown` (Linux, macOS); methods `isOnBatteryPower()`, `getCurrentThermalState()` (macOS), `getSystemIdleState`, `getSystemIdleTime`; property `onBatteryPower`. The page documents no low-power-mode or battery-saver API — [DOC] [Electron docs: powerMonitor](https://www.electronjs.org/docs/latest/api/power-monitor).
- Our own earlier note proposed wiring `powerMonitor.on('on-battery')` / `isOnBatteryPower()` and `'thermal-state-change'` to a force-all flag, mirroring `SetForceAll` (browser: Battery Status API is Chromium-only, a hint only) — [LOCAL] `research_notes/2026-11-19-telegram-desktop/reaction-animation-engine.md` lines ~313-318.
- Slack's multi-workspace Electron memory work (minimal client, shared process): see section 4 — [DOC] [slack.engineering](https://slack.engineering/reducing-slacks-memory-footprint/).
- Discord's Electron 42 upgrade traded CPU for memory (median CPU −17%, memory +4%) and the 4 GB restart experiment (section 4) — [NEWS] [Windows Latest 27 Sep 2026](https://www.windowslatest.com/2026/09/27/electron-is-one-of-windows-11s-biggest-ram-offenders-and-discords-game-mode-doesnt-fix-it/).
- Press measure: WhatsApp, Teams and Discord combined ≈1.5 GB at idle (single-source claim) — [NEWS] same article.
- A Chinese-language blog (non-official) notes `app.getAppMetrics().percentCPUUsage` is an average since the previous call and renderer processes appear as type `Tab` — [FORUM] [juejin post](https://juejin.cn/post/7708207441481449498); unverified against official docs.

### Inferences
- Because only on-battery/thermal signals exist in Electron, a battery-percentage threshold would require polling the Chromium Battery Status API in a renderer (Chromium-only) or a native module; Telegram avoids this by trusting the OS saver flag.
- The Discord restart precedent suggests a "restart renderer when RSS > N after idle, once per day, preserve drafts" pattern; it is shipped (or tested) only as a stopgap and the vendor says so, so it is evidence of what is done, not what is recommended.

### Gaps
- No first-party Electron or Chromium doc found on renderer memory limits and restart (e.g. `render-process-gone` handling, `app.getAppMetrics` memory fields) — search returned only powerMonitor pages.
- Discord/Slack engineering blog posts specifically on Discord's renderer memory work (e.g. discord.com/blog) were not found in this pass.
- `backgroundThrottling` behaviour not verified from official docs.

## 6. Cross-app comparison matrix (evidence quality in brackets)

### Takeaway
Only Telegram (Desktop and Android) ships a battery-aware, per-category animation degrade, and only Desktop's is source-verified; the rest give manual toggles or resource-pressure modes aimed at video/memory. Zalo PC, our reference, measures but does not throttle.

### Cited Findings
| App (desktop) | Manual animation controls | Automatic trigger | Threshold | What degrades | Recovery | Memory approach | Evidence |
|---|---|---|---|---|---|---|---|
| Telegram Desktop 7.4.4 | 11 per-category flags (stickers, emoji, reactions menu, messages, status, wallpaper, spoiler, effects, calls, interface) | OS battery saver / low-power (Win `GUID_POWER_SAVING_STATUS`; macOS Low Power Mode, critical thermal, or battery ≤ OS low-warn level; Linux power-saver profile) | None in app; OS decides | All flags forced on; `anim::SetDisabled`; static first frames; reaction bursts only via "Interface animations" | Automatic on OS state change; saved flags untouched; user can set "ignore" | Disk Lottie cache, 512×512 cache cut-off, 2 MiB file cap, no frame cache/concurrency cap for reaction bursts; no memory-pressure trigger | [SRC] (+[CHG]) |
| Telegram Android | Per-feature toggles + 3 presets | Battery % ≤ user level | Default 10% fallback (via summariser), remote-overridable; level polled every 60 s | Preset 0 (everything off) | Automatic when level rises | None seen in LiteMode | [SRC][TOOL] + [DOC] blog |
| Zalo PC 26.12.10 | None found | None (measures RAM/CPU, battery unused) | None live | Nothing; only network-error image pool 6→3 | n/a | Fixed pools + server remote-config | [LOCAL] (code read) |
| Slack | "Automatically play animations in Slack" checkbox | None found | – | Emoji/GIFs static | Manual | Minimal client for background workspaces; unload after inactivity; 130–960 MB per team | [DOC] |
| Discord | Reduced Motion (+Sync with OS); autoplay toggles; hardware acceleration | Game Mode (rumoured, data-mined); 4 GB restart experiment (Windows) | 4 GB RSS, >1 h up, idle ≥30 min, no call, 1×/24 h | Game Mode: animations/effects; restart: whole app | Restart restores drafts/channels | Restart as stopgap; Electron 42 | [DOC][NEWS][FORUM]; unconfirmed rollout |
| Microsoft Teams (new) | Efficiency mode: default / never / always | Hardware-constrained or low free resources | Unpublished (≤8 GB RAM / old CPU reported) | Outgoing video resolution, startup chat, static message-pane image | Not documented | WebView2; Efficiency mode | [DOC] + [NEWS] |
| WhatsApp Desktop | None documented (mobile has animation controls) | None found | – | – | – | – | gap |
| Signal Desktop | None documented; `--disable-gpu` flag | None found | – | – | – | – | [DOC] partial |
| Messenger Desktop | n/a – discontinued 15 Dec 2025 | n/a | – | – | – | – | [NEWS] |

### Inferences
- If our reaction renderer needs a defensible, evidence-backed policy: (1) a boolean "power-saving forced" layer separate from user prefs, driven by OS battery-saver/low-power (Electron: `on-battery` + macOS thermal events as the closest available signal), (2) per-category flags with "Interface/reaction animations" being the one that stops reaction bursts, (3) automatic restore when the signal clears. This copies Telegram, not Zalo; the Zalo reference design would be "measure only".
- Memory-pressure handling for animated content has no published precedent beyond "cap concurrency" (tdesktop `kMaxPlays = 5` for effects) and "restart the app" (Discord).

### Gaps
- Windows/Linux Telegram Desktop battery behaviour was read from source only; not observed running on a laptop in this research.
- Several vendors' (WhatsApp, Signal, Messenger) desktop clients are closed or discontinued; no source-level evidence possible.
