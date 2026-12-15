# Zalo PC: how it sizes CPU / memory / workers

Checked on Zalo PC **26.12.10** (macOS), `app.asar` extracted, bundles grepped and read in context.

## Short version

Zalo PC has **no device tiers for CPU or RAM**. It never reads `navigator.deviceMemory`, and the only `hardwareConcurrency` / `deviceMemory` hits are Sentry telemetry attributes. Pool sizes are **fixed numbers in the code defaults that the server can override** (the remote-config path in `2026-12-09-zalo-remote-config.md`). It uses the core count in only two places, both for background jobs. The one live CPU/RAM check it has does nothing in practice.

## What the code does

| Area | How it is sized | Where |
|---|---|---|
| OCR (zocr) | `max_parallel_tasks: Math.max(1, os.cpus().length)`, `max_concurrent: 1`, remote config `zocr` | `main.js` `6Wuh`, `9hEv` |
| Message-transfer / IE file migration | `new PQueue({ concurrency: os.cpus().length \|\| 4 })` | `shared-worker`, `compact-app-pc` |
| Media DB migration | `media_migration_db.max_running_concurrency_job: 5` (remote), plus `delay_time_per_job` / `delay_time_each_k_jobs` pauses | `default-main-startup-shared-worker` |
| Preview-thumb worker | `preview_thumb_min_workers: 1`, `preview_thumb_max_workers: 1` (remote, `image.*`) | config defaults |
| Image check/preload pools | `uncontrolled_pool_size: 8`, `controlled_pool_size: 6`, `throttle_controlled_pool_size: 3` | `image.*` |
| Image throttle trigger | Drops to 3 when the last `throttle_check_range: 20` checks have more than 18 NotReady / NoService / Timeout. **Network errors, not CPU.** Recomputed at most every `monitor_stats_range: 200` ms | `default-login-main-startup-shared-worker` |
| Media utility process | `UV_THREADPOOL_SIZE: "16"` fixed (libuv pool) | `main.js createUtilityProcess` |
| Other fixed pools | `download_pool_size: 20`, `max_pool_size: 50`, `concurrency_limit: 10` | config defaults |
| Idle scheduling | `MetriczUtilsAPI.requestCpuIdle(fn)` runs low-priority work (metrics) later. In the toolbox it is just `setTimeout(fn, timeout \|\| 1000)` | `main.js`, toolbox |

## RAM / cores are measured, not used

- `OSMetrics.recordTotalRamAndCpuCore()` (main.js) buckets RAM (≤4/8/16/32/128 GB, >128 GB) and cores (≤4/8/12/16/32, >32) and sends them as QoS cmd 99886–99891. Gated by the remote flag `record_total_ram_and_cpu_core`. **Analytics only**: no pool reads it.
- `getSystemInfo()` records `totalmem`, arch and OS version for logs and Sentry.
- `process.getHeapStatistics()` / `getProcessMemory()` → memory/CPU metric schemas with timelines (metricz). Reporting only.

## The one live load check (and why it does nothing)

The disk-usage scanner (`[RES-MNT]`, `main-startup`) samples CPU over 1 s from `os.cpus()` times, plus `(totalmem - freemem) / totalmem`, before a scan:

```js
e.cpu >= full_disk_check.high_cpu || full_disk_check.high_mem
  ? (log "CPU or MEM usage is too high…", FINISH_CALCULATE)
  : FINISH_CALCULATE
```

- `high_cpu` / `high_mem` are **not in the code defaults** (`full_disk_check` has only `interval`, `threadhold`, `low_capacity`, …), so `cpu >= undefined` is false.
- `high_mem` is tested as a bare flag. Measured memory is never compared to it.
- Both branches then run the same scan. At most it writes a log line.

## Not used anywhere

- Compute Pressure API (`PressureObserver`).
- `os.loadavg()`, `process.getSystemMemoryInfo()`, battery state.
- `powerMonitor` only drives the Sentry ANR watchdog and the auto-restart and usage tracking (lock, unlock, suspend, resume). It is not used for throttling.
- Thermal state only appears as a Sentry attribute name.

## For our reaction worker presets

- Zalo's pattern is **fixed defaults + remote override per key**, with cores used only as an upper bound for background batch jobs.
- Adaptive throttling exists only for network health (an error-count set point over a sliding window), not for CPU.
- Sizing from `hardwareConcurrency`, tiering from `deviceMemory` and Compute Pressure hysteresis would go **beyond** what Zalo PC does. There is no Zalo precedent to copy for them.
