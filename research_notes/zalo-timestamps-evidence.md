# Raw evidence: Zalo PC message time and server routing (13 Nov 2026)

Write-up: `zalo-timestamps-and-regions.md`. This note keeps the method, ids and hashes.

## Method
- Static reading only. No run, no traffic capture, no DB opened, no keys read.
- `npx --yes @electron/asar extract /Applications/Zalo.app/Contents/Resources/app.asar <scratch>/zalo/app` (Zalo for macOS 26.11.10).
- Searched the minified bundles with grep and a small Python script that maps a match offset to the enclosing webpack module id.

## Bundles (sha256, first 16 hex)
- `pc-dist/lazy/default-login-main-startup-shared-worker-znotification.4bb5e1e2c2e9bab4f7b3.js`: `32090ad21922a614`
- `pc-dist/lazy/main-startup.89bb530b91927fd5dd28.js`: `899609aa5a03f339`

## Module ids
| Id | Role | Snippet found |
| --- | --- | --- |
| `bUXd` | system-time (logger tag `system-time`) | `getServerInfo("sys_time")`, `setOffsetClient(1e3*n-a)`, `getTimeNow(){return this.active?Date.now()+this.offsetClient:Date.now()}`, `d=2e4`, retry `e>5`, `startCheckChange` interval `5e3` with jump test `t-e<4e3\|\|t-e>12e4`, `init(e){Math.abs(e)<=6e4?…` |
| `Em8I` | chat window controller | `const e=I.default.getTimeNow(); … status:L.MSG_LOCAL,sendDttm:e,localDttm:e,cliMsgId:t.clientId` |
| `XS0u` | storage layer | `__trackSendDttmLocalMessage(e,t){… Zt.set(t+"_"+e.cliMsgId,e.sendDttm+"")}`; `Zt=new T.a(500)` (500-entry cache); in add-messages: `"0"==e.uidFrom&&(n=Zt.get(t+"_"+e.cliMsgId))`, `Math.abs(Number(e.ts)-n)<=12e4&&(setPairLocalServerTime(t,{localTime:n,serverTime:Number(e.ts)}),e.serverTs=e.ts,e.ts=n)`; else `n.serverTime<e.ts&&n.localTime>e.ts&&(e.serverTs=e.ts,e.ts=Number(n.localTime)+1, …)`; then `n.sort((e,t)=>e.ts!=t.ts?Number(e.ts)-Number(t.ts):MessageIdComparator.compare(e.msgId,t.msgId))` |
| `pN1M` | pair store | `setPairLocalServerTime(e,t)` keeps only a pair whose localTime and serverTime are both ≥ the stored one; `getPairLocalServerTime(e)`; `setLastTimeForLocalGenTime` |
| `AyM1` | date formatting | `new Date(1*e)` → `getHours()`, `getMinutes()`, `timeZone:a.getTimezoneOffset()/60*-1` |

## Timezone and routing counts (all `pc-dist/lazy/*.js` + `pc-dist/*.js`)
- `Asia/Ho_Chi_Minh`: 0, `GMT+7`: 0, `getTimezoneOffset`: 18, `timeZone:`: 20.
- `zpw_service_map_v3`: 8, `zpw_service_map_new`: 8, `zpw_ws`: 2 (lazy bundles).
- Chat-side hosts seen: `chat.zalo.me`, `zimsg.chat.zalo.me`, `zfml.chat.zalo.me`, `zcld.chat.zalo.me`, `maint.chat.zalo.me`. File hosts: `f12-zpcloud.zdn.vn`, `f14-zpcloud.zdn.vn`, `f6-group-zf.zdn.vn`, `b-f62-zpg-r.zdn.vn`. No region words (sg, us, eu, jp) in any host.

| `ZwwW` | server-info client | `_handleSucess`: `v.default.init(1e3*e.server_time-e.request_start_time)` on the first call; `_responseHandler`: `s.data.request_start_time=a.requestStartTime` (client clock, also used as `now()-requestStartTime` for request cost) |

## Not traced
- The exact login call that returns `zpw_service_map_v3`, and its fields.
- Which clock `requestStartTime` reads on a re-sync after the corrected clock is active.
