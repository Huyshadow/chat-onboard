# Reaction OKR checks

Five key results (KRs) for message reactions, each measured on the **live stack** (Go core, CS, account service,
Postgres and Redis in Docker, started by `scripts/test-live.sh`) through the real web client or the real desktop app.
The scripts are in `scripts/okr/`, the specs in `tests/e2e/reaction/live-*.spec.ts`.

| KR | What it proves | Script | Specs |
| --- | --- | --- | --- |
| KR1 | Smooth animation under load: every 1 s window ≥ 50 fps, 0 long tasks > 50 ms while 54 msg/s arrive | `kr1-animation.sh` | `live-animation-noise` |
| KR2 | Spam taps stay bounded: ≤ 2 REACT frames/s at 20 taps/s, every tap counted once, RATE_LIMITED honoured | `kr2-spam.sh` | `live-spam`, `live-ratelimit` |
| KR3 | Devices agree fast: every screen equals the server, p95 ≤ 1,000 ms | `kr3-sync.sh` | `live-sync` |
| KR4 | Offline to online: caught up within 5 s, nothing replays, offline taps saved exactly once | `kr4-o2o.sh` | `live-o2o-catchup`, `live-o2o-offline-taps` |
| KR5 | Local storage never blocks: storage contract passes, 0 long tasks while the store writes | `kr5-dal.sh` | vitest `tests/contract`, `test:idb-browser`, `live-dal-longtask` |

What each KR sets up and how the client meets it, in plain words, is in the run's HTML report (section
"Each KR: precondition and how we solve it").

## Running it

| Command | What it runs |
| --- | --- |
| `pnpm test:okr` | KR1 to KR5 on the web client, one after another, then the KR table, the tap ledger and the HTML report |
| `pnpm test:okr:desktop` | The same on the packaged Electron app (`OKR_CLIENT=desktop`) |
| `pnpm test:okr:svg`, `pnpm test:okr:desktop:svg` | With still SVG icons instead of Lottie (KR1 then checks that nothing animates) |
| `pnpm test:okr:1` … `pnpm test:okr:5` | One KR |
| `OKR_KRS="kr1-animation kr3-sync" pnpm test:okr` | Only those KRs (the others show as "Not run") |
| `pnpm test:okr:demo` | A visible run for an audience (`scripts/okr/demo.sh`) |
| `pnpm test:reaction` | Unit tests in `tests/unit/reaction` and the reaction storage contract. No browser, no server. |

A KR that fails does not stop the run: every KR runs and the script exits non-zero at the end, naming the failed KRs.
Only one live runner at a time: the stack, its database and Redis DB 4 are shared.

Options (environment): `OKR_CLIENT=web|desktop`, `OKR_REACT_FORMAT=lottie|svg|sprite`, `OKR_RENDERER` /
`OKR_WORKERS` / `OKR_INTERACT_STOP` (renderer benchmark), `OKR_OBSERVE=0` (no observe collector),
`OKR_KEEP_STACK=1` (leave the stack up between KRs).

## Where the results go

- `.run/okr-runs/<run id>/checks/*.json`: one file per check (`row`, `name`, `status`, `value`, `threshold`, `measured`).
  `.run/kr1` is a link to the latest run's checks.
- `.run/okr-runs/<run id>/backend/`: the CS and core logs of each KR; `scripts/okr/ledger.mjs` follows every tap from the
  click to the server row and to every device's screen.
- `.run/okr-runs/<run id>/report.html`, latest at **`.run/okr-report.html`**: status per KR and client, headline numbers
  against the run before, fps and latency charts, every check, the tap ledger. Rebuild it by hand with
  `node scripts/okr/report-html.mjs [run id]`.
- While a run is going, the OKR board at `$CHAT_OBSERVE_URL/okr` (default `http://127.0.0.1:7090/okr`) shows live state.
  See [observability](../../docs/observability.md).

## Reading the status

| Status | Meaning |
| --- | --- |
| Pass | The check ran and met its threshold. |
| Fail | The check ran and missed its threshold. Its details give the measured value and the limit. |
| Not valid (`deferred`) | The check ran, but the measurement does not count, for example "no animation played" because the reaction files were missing. |
| Missing | The check never ran (the spec died first). Read `backend/*-electron-direct-e2e.log` in the run folder. |
| Not run | The KR was left out of this run (`OKR_KRS`). |

A KR passes only when all of its checks pass.

## Probe controls

Every live check proves its probe works, so a broken probe cannot pass: the long-task observer must see an injected
120 ms block, and the no-replay check must see live reactions play before the outage and after the catch-up.

## Numbers depend on the machine

fps and long tasks depend on the machine and on what else runs. Compare a run only with earlier runs on the same
machine and client (the report's "was" values do that), and never run the OKRs next to a demo, a benchmark or another
live e2e suite.
