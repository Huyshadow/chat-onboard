# Zalo PC message time and server routing: what the code does (checked 13 Nov 2026)

> Checked against Zalo for macOS 26.11.10 by reading the shipped app code. Nothing was run and no traffic was captured. Anything decided by the server is marked **Can't tell from the code**. This is step 1 of the research on groups whose members live in different countries. Raw evidence: `research_notes/zalo-timestamps-evidence.md`.

## The short version

- **The time you see on your own message is your send time, not the server's.** If the server's time is within 2 minutes of it, the app keeps your local send time for display and stores the server's time aside.
- **Order in a chat comes from timestamps, not a sequence number.** Messages are sorted by time, then by message id. To stop a friend's message from appearing above yours, the app moves it to "your time + 1 ms".
- **For our two metrics: Zalo trades reliability for speed.** Sending feels instant, but members in different countries can see a different order in the same group.
- **The app corrects your clock toward the server's.** At login it asks the server for the time and adds the difference to every "now". It re-asks if your computer's clock jumps.
- **Times are shown in each viewer's own timezone.** There is no fixed Vietnam timezone in the code.
- **Whether Zalo has regional servers: Can't tell from the code.** The server tells the app which hosts to use at login, and no host name contains a region.

## How message time works, in plain words

When you log in, the app asks the server "what time is it?" and remembers how far your computer's clock is from the server's. Every time the app needs "now" after that, it uses your clock plus that difference. Call this the **corrected clock**.

You press send. The app stamps the bubble with the corrected clock and remembers that time against the message's client id (a random id the app picks for each message).

The server accepts the message and pushes it back with its own time. If the two times are within 2 minutes of each other, the app keeps **your** time for display. This stops your bubble from jumping when the server's answer arrives.

That causes a problem. Say a friend's message reached the server just after yours, but its server time is still earlier than your local time. Sorted by time, it would appear above your message. So the app remembers one (your time, server time) pair per chat. Any incoming message whose server time falls between the two is moved to "your time + 1 ms", so it shows just below yours.

Finally, messages are sorted by time, then by message id. The label under each bubble is that time, converted to the viewer's own timezone.

### The four time fields

| Field | What it holds |
| --- | --- |
| `localDttm` | When you pressed send, by the corrected clock |
| `sendDttm` | The send time used for the bubble (same corrected clock) |
| `ts` / `serverTime` | The server's time for the message, or your local time after the swap above |
| `serverTs` | The server's original time, kept when `ts` was swapped |

## Step by step, with numbers

### Step 1: correct the clock (at login)

The first server-info call at login returns `server_time`, **in whole seconds**. The client also remembers its own clock when the request left (`request_start_time`). The difference becomes the offset:

```
offset = server_time × 1000 − request_start_time      (milliseconds)
now    = device clock + offset                         (every "now" after this)
```

- If the offset is 60 s or less, the app accepts it straight away.
- If it is larger, the app asks the server again with a dedicated time request. If that answer says 20 s or more, it asks again to confirm, up to 5 times, 10 s apart.
- An answer that took more than 20 s to come back is thrown away.
- Every 5 s a timer checks whether the device clock jumped: less than 4 s or more than 2 min passed between checks. If it did, the app asks the server again.

**How accurate is it?** Not very, by design:

| Error source | Size | Why |
| --- | --- | --- |
| Server time in whole seconds | clock reads up to ~1 s **slow** | The fraction of the second is lost (if the server drops it rather than rounding, which we can't see) |
| Network delay is not corrected | clock reads up to the one-way delay **fast**, e.g. ~100 ms from the US to a Vietnam server | The formula compares the server's time with the moment the request **left**, with no correction for the trip |

So two members' corrected clocks can disagree by about a second, in either direction. That is fine for labels like "10:05" and too coarse to order messages that arrive close together. Steps 3 and 4 try to fix this, but only for the "clock fast" direction.

### Step 2: stamp the message (when you press send)

The chat window stamps the bubble with the corrected `now`, in both `localDttm` and `sendDttm`. The storage layer remembers that time under `conversation id + client id`. This memory holds the last **500** messages and is lost when the app restarts.

### Step 3: your own message comes back

The server's copy arrives, either as the HTTP answer or as a WebSocket push. If it is your message and the storage layer still remembers its local time:

- **Server time within 2 minutes of local time:** show the local time. Move the server's time to `serverTs`. Remember the pair (local time, server time) for this chat.
- **More than 2 minutes apart:** show the server's time. The bubble may move.

### Step 4: other people's messages come in

For each incoming message the storage layer looks up the chat's latest pair:

- **The server time falls between the pair's server time and local time:** the message would sort above your message even though the server got it after yours. So it is shown at "local time + 1 ms", and the pair moves forward by 1 ms so the next one lands at +2 ms.
- **Otherwise:** the message keeps the server's time.

### Step 5: sort and show

The batch is sorted by `ts`, then by message id. The label is `ts` converted to the viewer's own timezone.

### Worked timeline

Two members: **Huy** in Hanoi, close to the server, so his clock is about right. **Tom** in San Francisco, ~100 ms each way. Tom presses send on "A" at true time 10:00:00.000, so A reaches the server and is stamped **.100**. Times below are seconds after 10:00:00. What Tom sees depends on which way his corrected clock is off.

**Case 1: Tom's clock is exact.** A shows at .000 on his screen, and the pair is (local .000, server .100). The window is empty, because local is earlier than server. Huy's "B", stamped .050, keeps .050 on Tom's screen. The order is **B, A** on both screens. ✅

**Case 2: Tom's clock is 0.4 s fast** (the time sync went through a slow moment). A shows at .400, and the pair is (local .400, server .100). Mai's "C" from Tokyo is stamped .250, so it falls inside the window and moves to .401 on Tom's screen. Tom sees **A, C**. Huy sees A (.100), C (.250): **A, C**. ✅ This is the case the fix-up was built for.

**Case 3: Tom's clock is 0.7 s slow** (the dropped fraction of a second). A shows at **−0.700**, so the pair window is empty. Huy's "B" was stamped .050, before A reached the server, and keeps .050 on Tom's screen. Tom sees **A, B**. Huy sees **B, A**. ❌ The two screens disagree, and the fix-up can't help because it only handles a clock that is fast. Any message stamped in the 0.8 s before A arrived also shows below A on Tom's screen.

They can also drift apart over time. After Tom **restarts the app**, the 500-message memory and the pairs are gone. A message that comes back more than 2 minutes late skips the swap altogether.

### What happens in odd cases

| Case | What the app does | Effect |
| --- | --- | --- |
| Device clock wrong by 5 minutes | Offset fixes it at login | Labels correct |
| User changes the clock while the app runs | 5-second timer notices the jump, asks the server again | Labels correct after one round trip |
| Time server never answers | Gives up after 5 tries, uses the device clock | Labels follow the device clock |
| Server's copy arrives more than 2 minutes late | No swap; the server's time is shown | Bubble may jump in the list |
| You send from your phone | No local time remembered on PC | PC shows the server's time |
| More than 500 sends before the copies return | Oldest local times forgotten | Those bubbles show the server's time |
| App restarts | Pairs and the 500-message memory are lost | History is ordered by stored times, which mix local and server times |

## What we checked

### 1. Does the app trust the computer's clock?

**Verdict: Confirmed, it corrects it.**

- **What we thought:** messages are stamped with the device clock.
- **What the code does:** the system-time module (`bUXd`) asks the server for its time and stores the difference. From then on "now" is the device clock plus that difference.
  - If the difference is 20 seconds or more, it asks again to confirm, up to 5 times.
  - If the server's answer takes more than 20 seconds to come back, it gives up on that answer.
  - Every 5 seconds it checks whether the computer's clock jumped (less than 4 s or more than 2 min passed between checks). If so, it asks the server again.
  - Until it has an answer, it uses the plain device clock.
- **Why it matters:** two members in different countries with wrong clocks still get send times close to the server's.

<details><summary>Evidence</summary>

- `bUXd` (logger tag `system-time`): `getServerInfo("sys_time")` → `setOffsetClient(1e3*server_time - request_start_time)`.
- `getTimeNow(){return this.active?Date.now()+this.offsetClient:Date.now()}`.
- `d=2e4` (20 s), retry while `e<=5`; `startCheckChange` runs every `5e3` and re-syncs if `t-e<4e3||t-e>12e4`.
- First offset comes from login server-info (`ZwwW._handleSucess`): `init(1e3*e.server_time-e.request_start_time)`; `init` accepts it if `Math.abs(e)<=6e4`, otherwise fetches `sys_time`.
- `request_start_time` is the client's own clock when the request started (`ZwwW`: `s.data.request_start_time=a.requestStartTime`, the same value used for request cost `now()-requestStartTime`). `server_time` is multiplied by 1000, so it is in seconds.
</details>

### 2. Which time does your own message show?

**Verdict: Confirmed, your local send time, within a 2-minute window.**

- **What we thought:** the server's time, once the message is sent.
- **What the code does:** the chat window controller (`Em8I`) stamps the message with the corrected clock. The storage layer (`XS0u`) remembers that time for up to 500 recent messages. When the server's copy arrives and its time is within 2 minutes, the storage layer replaces the displayed time with yours and keeps the server's in `serverTs`.
- **Why it matters:** your bubble stays still. The cost is that your message and everyone else's are no longer on one shared clock.

<details><summary>Evidence</summary>

- `Em8I`: `const e=I.default.getTimeNow(); … status:L.MSG_LOCAL,sendDttm:e,localDttm:e`.
- `XS0u.__trackSendDttmLocalMessage`: `Zt.set(convId+"_"+cliMsgId, sendDttm)`; `Zt=new T.a(500)`.
- `XS0u` add-messages: own message (`uidFrom "0"`) and `Math.abs(Number(e.ts)-n)<=12e4` → `e.serverTs=e.ts, e.ts=n`.
</details>

### 3. How are messages ordered in a chat?

**Verdict: Confirmed, by time and then message id, with a per-device fix-up.**

- **What the code does:** after the swap above, the storage layer stores one (local time, server time) pair per chat (`pN1M`). An incoming message whose server time is between the two is moved to "local time + 1 ms". Then the batch is sorted by time, then by message id.
- **Example:** you send "A" at 10:00:00.500 by your clock. The server stamps A at 10:00:00.200. Your friend's "B" is stamped 10:00:00.300. Without the fix, B (0.300) would sort above A (0.500). With the fix, B becomes 0.501 and shows below A.
- **The gap:** the fix only works when your clock is fast. When it is slow, messages the server got *before* yours can show *below* yours, and nothing corrects that.
- **Why it matters:** each device fixes the order on its own. Two members can see a slightly different order, especially when one of them is on a slow link or far from the server.

<details><summary>Evidence</summary>

- `XS0u`: `n.serverTime<e.ts&&n.localTime>e.ts&&(e.serverTs=e.ts,e.ts=Number(n.localTime)+1, setPairLocalServerTime(...))`.
- `XS0u`: `n.sort((e,t)=>e.ts!=t.ts?Number(e.ts)-Number(t.ts):MessageIdComparator.compare(e.msgId,t.msgId))`.
- `pN1M.setPairLocalServerTime` only keeps a newer pair (both times ≥ the stored pair).
</details>

### 4. Which timezone is shown?

**Verdict: Confirmed, the viewer's own.**

- **What the code does:** the date formatter (`AyM1`) builds a JavaScript `Date` from the timestamp and reads hours and minutes from it, which uses the computer's timezone. `Asia/Ho_Chi_Minh` and `GMT+7` do not appear anywhere in the app code.
- **Why it matters:** a member in Tokyo and one in Hanoi see the same message at 11:00 and 09:00. That is correct.

<details><summary>Evidence</summary>

- `AyM1`: `new Date(1*e)` → `getHours()`, `getMinutes()`, `timeZone: getTimezoneOffset()/60*-1`.
- Counts across `pc-dist`: `Asia/Ho_Chi_Minh` 0, `GMT+7` 0.
</details>

### 5. Does Zalo route users to regional servers?

**Verdict: Can't tell from the code.**

- **What the code does:** the app does not hard-code its chat servers. At login the server sends a list of hosts (`zpw_service_map_v3`, with the WebSocket host under `zpw_ws`). The chat hosts that do appear in the code (`chat.zalo.me`, `zimsg.`, `zfml.`, `zcld.`) carry no region names. File hosts are numbered (`f12-`, `f14-`), which looks like storage groups rather than countries, but that is a guess.
- **Why it matters:** if Zalo does route by region, it does it on the server side at login, and the client doesn't need to know.

<details><summary>Evidence</summary>

- `zpw_service_map_v3` (8 hits), `zpw_service_map_new` (8), `zpw_ws` (2) in `pc-dist/lazy/*.js`.
- No host contains sg, us, eu or jp.
</details>

## What this means for our two metrics: fast and reliable

We measure a chat app on two things. **Fast:** how quickly a message appears and gets acknowledged. **Reliable:** no message lost, none duplicated, and every member sees the same order. Here is how Zalo's time handling scores on each, for a group spread across countries.

### Fast: Zalo makes sending *feel* fast

| What Zalo does | Effect on "fast" |
| --- | --- |
| Stamps the bubble with local time at once | The bubble appears instantly, even for a member far from the server |
| Keeps your time when the server's copy arrives | The bubble doesn't jump, so the send feels finished sooner |
| Corrects the clock once at login | No server round trip per message just to get the time |

The limit is the 2-minute window. On a very slow or flaky link, where the server's copy comes back more than 2 minutes later, the swap doesn't happen. The bubble then shows the server's time and can move in the list.

### Reliable: order is where Zalo is weakest

| Guarantee | Zalo PC | Why |
| --- | --- | --- |
| Same order for every member | **No** | Each device rebuilds order from timestamps and its own "+1 ms" fix-up |
| Your own messages stay in the order you sent them | **Mostly** | The swap keeps your send time, but the send-flow page shows a retried message can land behind later ones on the server |
| Order survives a restart or a long session | **Not always** | The table of local send times holds only the last 500 messages and lives in memory. After a restart, history uses server times, so the order can change |
| No duplicates on display | **Yes** | The chat view hides a local copy once the server copy, with the same client id, is loaded (see the send-flow page) |

**Example across countries:** see case 3 in the worked timeline. A member in the US whose corrected clock reads a little slow sends "A". A member in Vietnam sent "B" a moment earlier, so the server has B first. The US member sees A above B (their own local time wins), while the Vietnam member sees B above A. Both screens follow their own rules, and they disagree.

### How we would measure both, per country

| | Fast | Reliable |
| --- | --- | --- |
| **Client** | Time to bubble; send to ack, p50 and p95 | Messages still "sending" after 30 s; messages whose position changed after the ack |
| **Server** | Commit time; commit to delivered per region, p95 | Duplicates rejected by client id; gaps repaired by sync; members whose order differs (should be 0 with `seq`) |

Our backend already gives each message a per-conversation `seq`, so "same order for everyone" can be a hard rule for us, not a best effort. The cost is one extra field in every message, and nothing on the fast side.

## What we would do differently in our chat app

This section is opinion, not a finding.

- **Order by the server's per-conversation `seq`, not by time.** Our backend already assigns one. Every member then sees the same order, and the "+1 ms" fix-up isn't needed.
- **Use time only for the label.** Show the server's commit time in the viewer's timezone. Show the local time only while a message is still sending.
- **Still correct the clock**, as Zalo does, so "sending…" bubbles and "x minutes ago" labels look right on badly set computers. Use millisecond server time and halve the round trip, so the error is tens of milliseconds, not a second.
- **Put region choice in the login response**, the way Zalo's host list works. Clients then don't need an update when we add a region.

## Still unknown

- Whether Zalo sends users in different countries to different hosts. Settle by comparing the login host list, or the DNS answers for the chat hosts, from two countries.
- What the server uses to order messages internally. Settle with a test account: send from two devices at the same moment and compare `msgId` order with `ts` order.
- Whether the stored message keeps the local `ts` or the server `serverTs` after a restart. That decides how much the order moves. Settle by reading the stored row for a sent message in a test account.
- Whether the server rounds or drops the fraction of a second in `server_time`. Settle with one captured login response.

Notion: https://app.notion.com/p/417c53c1d44c81f1b67ac8adf8b0926e

## Corrections to earlier pages

- None conflict directly. The send-flow page says nothing keeps messages in order on the way **out**. This page adds that on the way **in**, order is rebuilt from timestamps per device.
