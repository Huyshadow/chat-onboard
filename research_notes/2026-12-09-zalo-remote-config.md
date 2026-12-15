<table-of-contents />

<callout icon="💡" color="blue_bg">
<b>Short version.</b> Zalo PC keeps <b>no feature settings in a local env file</b>. Every setting has a <b>safe default written in the code</b>. After login the app asks the server for the current settings, checks each one, and uses the server value only if it is the right type. Otherwise it keeps the default <i>for that one setting</i>. It asks again <span color="blue"><b>every 1 hour</b></span>, and the server can also <b>push a change over the socket</b>. So the team changes a setting on the server, and every user gets it with no new build and no restart.
</callout>

## How it works, in plain words

Think of it as a dial with a factory position:

1. **Factory position.** Each feature ships with defaults in the code. Example for reactions: `enable_reaction_v2 = false`, `max_popup_username_character = 25`, `emoji_list_animation_duration = 100`, `r_icon_max_length = 30`, `max_conversation_queue_size = 10`.
2. **Ask the server.** After login, the app calls `GET /api/login/getServerInfo`. The reply has a block `settings.features`, with one entry per feature (for example `reaction_v2: {...}`).
3. **Check each value.** For every key, the app checks the type (number, boolean, and so on). If it is right, the server value wins. If it is missing or wrong, that key keeps its default. One bad value never resets the others.
4. **Tell whoever is listening.** Each feature's config object keeps a list of listeners and calls them when new values arrive, so screens can update live.
5. **Keep it fresh.** On success the app asks again in 1 hour. On failure it retries sooner, with a growing wait. The server can also push an `update_config` action over the socket at any time.

```mermaid
sequenceDiagram
    participant App as App (defaults in code)
    participant Srv as Server
    App->>App: start with built-in defaults
    App->>Srv: GET /api/login/getServerInfo
    Srv-->>App: settings.features { reaction_v2: {...}, ... }
    App->>App: per key: right type? use it : keep default
    App->>App: notify listeners (UI updates)
    loop every 1 hour (sooner after an error)
        App->>Srv: GET /api/login/getServerInfo
    end
    Srv--)App: socket push: server_info / update_config
```

## What the code does (each claim checked)

<table fit-page-width="true" header-row="true">
<colgroup><col width="190" /><col width="110" /><col /></colgroup>
<tr><th>Claim</th><th>Status</th><th>What the code shows</th></tr>
<tr><td>Defaults live in the code</td><td color="green_bg">Confirmed</td><td>`Nk8M` and `UcF8` hold the default objects (`reaction_v2`, `mark_unread`, `delete_recall_v2`, `media_files`, …).</td></tr>
<tr><td>Fallback is per key and type-checked</td><td color="green_bg">Confirmed</td><td>`+uX1` `.key(k).number` / `.boolean` returns the server value only if the type matches, otherwise that key's default. `yhZf` does the same for the reaction keys.</td></tr>
<tr><td>Fetched from the server after login</td><td color="green_bg">Confirmed</td><td>`MjbT._callApi` → `fBUP.getServerInfo` → `{authDomain}/api/login/getServerInfo` (cmd 11323). The login reply's `config` also goes through the same `mergeConfig` path (`dThN`).</td></tr>
<tr><td>Refreshed every hour</td><td color="green_bg">Confirmed</td><td>`_handleSucess` → `_setTimerRequest(ONE_HOUR)`. Errors use backoff tables (no network / timeout / other).</td></tr>
<tr><td>Live push over the socket</td><td color="yellow_bg">Partly</td><td>`8RMw.processAction` → event `UPDATE_SERVER_CONFIG_BY_SOCKET` → `3OF5` checks `act:"server_info"`, `act_type:"update_config"` → `MjbT.updateConfigBySocket`. In this build it only applies `download_domains_swap`; the channel is general, the handling is narrow.</td></tr>
<tr><td>Values that arrive early are kept</td><td color="green_bg">Confirmed</td><td>If a feature has not registered yet, its value waits in the registry `_cache` and is picked up when the feature registers.</td></tr>
<tr><td>Staging switch from the server</td><td color="green_bg">Confirmed</td><td>`cslper: 1` marks the account as staging and re-applies every config entry.</td></tr>
<tr><td>Saved locally for the next start</td><td color="red_bg">Not found</td><td>No local save in the loader. A cold start seems to run on code defaults until the first reply. Not proven.</td></tr>
</table>

<toggle heading="h3">
Evidence: modules and how this was checked

- App: Zalo PC 26.11.10, `app.asar` extracted, bundles `lazy/default-login-main-startup-shared-worker.*.js` and `lazy/main-startup.*.js` split per module with `research_notes/zalo-tools/split.mjs`, then analysed with rea (`analyze-javascript-application`).
- `Nk8M`: reaction_v2 defaults. `UcF8`: feature config objects (`new Config(name, defaults)`).
- `+uX1`: config entry class (typed `.key()`), registry (`serverConfigs` setter, `_cache`, `cslper`), listeners on `data` change.
- `yhZf`: `ENABLE_REACTION_V2` and the other reaction getters with typed fallback.
- `1erv`: `change_media_db.should_use_new_media_db_flow` (same pattern, another feature).
- `MjbT`: server-info manager (fetch, success → 1 h timer, error backoff, `forceRequest`, `updateConfigBySocket`). Base class `UrzB` owns the timer.
- `fBUP.getServerInfo`: `/api/login/getServerInfo`, params `imei`, `type`, `client_version`, `computer_name`, signed.
- `dThN`: login path, `mergeConfig(t.config)` + `serverConfigs = t.config`.
- `8RMw` → `3OF5`: socket action → config update.
- `MNOV`, `Kust`: debug menu "Force get new serverconfig", "get server info every 1min".
</toggle>

## What this could mean for our reaction settings

<callout icon="🧭" color="gray_bg">
Opinion, not decided. Today every `REACTION_*` value is read from `frontend/.env` (or the process env) at startup, so each machine needs its own file and a restart to change a value.
</callout>

- <span color="green"><b>Already in place:</b></span> code defaults (`DEFAULT_REACTION_CONFIG`) and a per-key validity check (`KEYS[*].valid`) in `frontend/src/shared/reaction-config.ts`.
- <span color="orange"><b>Gap:</b></span> `reactionConfigOf` returns <b>all</b> defaults if any one field is invalid. It should fall back per key, so one bad value keeps the rest.
- <b>Server:</b> send a `settings.features.reaction` block in the login/handshake reply (or a small config endpoint). Values can live in a server config file, so <b>no Postgres/Redis change</b>.
- <b>Client:</b> refetch every hour, and accept a socket `update_config` push for live changes.
- <b>Live vs next start:</b> cooldowns, limits and scroll rules can change live. `REACTION_RENDERER`, `REACTION_WORKERS` and `REACTION_WORKER_CLOCK` only make sense at startup.
- <b>Env stays for dev:</b> `REACTION_*` env vars and `--reaction-config=` become a local override on top of the server values, still useful for benches.

## Still unknown

- Whether the fetched config is saved anywhere for the next cold start.
- Which other features the socket push will handle in later builds (today only `download_domains_swap`).
- What the real server reply contains for a given account. That needs a capture on a logged-in client, and we don't read live account data.
