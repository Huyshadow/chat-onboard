# Reaction · Performance report (phần 05)

_Sinh lúc 2026-12-19 08:37 từ `bench-results/raw-2026-12-18T09-21-27.json` · 33/33 ô ok · renderer chính: **ThorVG Worker**_

## Kết luận

**Đạt 14/14 target** (0 TBD). Không trụ nào trượt.

1. **14/14 target đạt** (median 3 run, desktop ×1; 8 target là target tạm ⚑). Không trụ nào trượt.
2. **Không trụ nào trượt; điểm cần theo dõi ở trụ Nhẹ:** ThorVG Worker giữ main thread ở 0,33 ms/frame (lottie-web SVG 2,17 ms), đổi lại tổng CPU (main + worker + GPU) khi animate ×10 là 445 ms/s so với 233 ms/s của SVG (≈ 1,9×).
3. **Nên ship ThorVG Worker.** Với hiệu ứng lớn ×40 (workload slide 33), renderer vẽ trên main hoặc tụt FPS (SVG 29, Canvas2D 43) hoặc chiếm 14 ms main mỗi frame (ThorVG main, 59 fps), còn ThorVG Worker giữ 60 fps với 0,47 ms. Storm 180 reaction/s vẫn 58 fps, 0 long task. Mọi chỉ số người dùng thấy (tap 12,8 ms, E2E 540 ms, 60 fps, 0 lost/dup) đều đạt xa ngưỡng. Hai việc cần làm sau khi ship: chốt các target tạm ⚑ và giảm CPU ngoài main (insight 1).

## Bảng điểm 4 trụ + scalability

| Trụ | Chỉ số | Actual (median) | Target | Nguồn target | Status | Runs |
|---|---|---|---|---|---|---|
| Nhanh | Tap → Feedback P95 | 12,8 ms ⚠ lệch 48% | < 200 | slide 30 · Ngoài KR · ngưỡng INP | ĐẠT | 3 |
| Nhanh | E2E latency P95 (2 receiver) | 540 ms | <= 1000 | slide 30 · KR hội tụ p95 | ĐẠT | 3 |
| Mượt | FPS khi animate (presented, ×10) | 59,9 fps | >= 50 | slide 29 · Mục tiêu 50 | ĐẠT | 3 |
| Mượt | Dropped frames | 0,2 % ⚠ lệch 50% | <= 5 | target tạm ⚑ | ĐẠT | 3 |
| Mượt | Độ đều: P99 presented interval | 18,6 ms | <= 33.4 | target tạm · slide 28: ≤ 2 vsync ở 60 Hz ⚑ | ĐẠT | 3 |
| Mượt | Long tasks > 50 ms khi animate | 0  | <= 0 | target tạm · slide 27/29: main bị chặn > 50 ms ⚑ | ĐẠT | 3 |
| Mượt | Main thread ms/frame | 0,3 ms ⚠ lệch 12% | <= 4 | target tạm ⚑ | ĐẠT | 3 |
| Đúng | Lost + dup + order (sync + offline) | 0  | == 0 | slide 30 · KR thiếu / trùng (lost + dup + order) | ĐẠT | 3 |
| Đúng | Offline recovery (max receiver/sender) | 2.163 ms ⚠ lệch 38% | <= 5000 | slide 30 · KR không có số · target tạm ⚑ | ĐẠT | 3 |
| Đúng | Multi-device consistency | 100 % | >= 100 | slide 30 · suy ra từ KR | ĐẠT | 3 |
| Nhẹ | Request/s khi 20 taps/s | 1,9 req/s | <= 2 | slide 30 · KR spam: 20 taps/s ≤ 2 req/s | ĐẠT | 3 |
| Nhẹ | CPU idle (renderer process) | 3,4 % core ⚠ lệch 12% | < 5 | target tạm · prompt sanity: idle CPU < 5% ⚑ | ĐẠT | 3 |
| Nhẹ | Leak sau 200 play/destroy (heap/WASM/DOM/listener) | 0 % | <= 5 | target tạm · slide 31: play/destroy → về baseline ⚑ | ĐẠT | 3 |
| Scale | Điểm gãy: số anim vẽ được lớn nhất giữ ≥ 50 fps, 0 long task (cap 40) | 40 anim | >= 40 | target tạm · slide 31: 40 reaction ⚑ | ĐẠT | 3 |

⚑ = target tạm (slide ghi TBD/“cần chốt” hoặc chưa có trên slide).

## Sơ đồ

### Metric tree

```mermaid
graph LR
  ROOT["Trải nghiệm Reaction tốt"]
  ROOT --> P0["Nhanh"]
  ROOT --> P1["Mượt"]
  ROOT --> P2["Đúng"]
  ROOT --> P3["Nhẹ"]
  ROOT --> P4["Scale"]
  P0 --> M0["Tap → Feedback P95<br/>12,8 ms · < 200"]:::ok
  P0 --> M1["E2E latency P95 (2 receiver)<br/>540 ms · <= 1000"]:::ok
  P1 --> M2["FPS khi animate (presented, ×10)<br/>59,9 fps · >= 50"]:::ok
  P1 --> M3["Dropped frames<br/>0,2 % · <= 5"]:::ok
  P1 --> M4["Độ đều: P99 presented interval<br/>18,6 ms · <= 33.4"]:::ok
  P1 --> M5["Long tasks > 50 ms khi animate<br/>0  · <= 0"]:::ok
  P1 --> M6["Main thread ms/frame<br/>0,3 ms · <= 4"]:::ok
  P2 --> M7["Lost + dup + order (sync + offline)<br/>0  · == 0"]:::ok
  P2 --> M8["Offline recovery (max receiver/sender)<br/>2.163 ms · <= 5000"]:::ok
  P2 --> M9["Multi-device consistency<br/>100 % · >= 100"]:::ok
  P3 --> M10["Request/s khi 20 taps/s<br/>1,9 req/s · <= 2"]:::ok
  P3 --> M11["CPU idle (renderer process)<br/>3,4 % core · < 5"]:::ok
  P3 --> M12["Leak sau 200 play/destroy (heap/WASM/DOM/listener)<br/>0 % · <= 5"]:::ok
  P4 --> M13["Điểm gãy: số anim vẽ được lớn nhất giữ ≥ 50 fps, 0 long task (cap 40)<br/>40 anim · >= 40"]:::ok
  classDef ok fill:#d9f2e3,stroke:#2e9d6a,color:#0d3b24
  classDef bad fill:#fadcd6,stroke:#c9452f,color:#4a120a
  classDef tbd fill:#ececec,stroke:#8a8a8a,color:#333
```

### Điểm đo trên đường đi của một reaction

```mermaid
sequenceDiagram
  autonumber
  participant U as Người dùng (Playwright click)
  participant S as Sender page
  participant W as Chat worker / outbox
  participant CS as Chat server
  participant R as Receiver page ×2
  U->>S: pointerdown trên reaction-btn (event.timeStamp = t0)
  S->>S: play() → frame đầu: performance.mark('bench:feedback') = t1
  Note over S: Tap→Feedback = t1 − t0 · Event Timing = input → paint kế tiếp
  S->>W: trigger({id}) · triggers[i].t = Date.now()
  W->>CS: REACT batch (flush ≤ 500 ms) · gate đếm frame + bytes
  CS-->>W: REACT_ACK_BATCH {seq}
  CS-->>R: REACT_SIGNAL {conv, seq}
  R->>CS: GET /api/reacts/log (since cursor) · bytes HTTP
  R->>R: reactsPulled → received.push({rev, t = Date.now()})
  Note over S,R: E2E_k = t(received rev ≥ seq_k) − triggers[k].t · lost/dup/order so với log server
```

## 01 · Nhanh

| Chỉ số | Profile | p50 | p95 | Ghi chú |
|---|---|---|---|---|
| Tap → Feedback (pointerdown → frame đầu) | desktop ×1 | 9,6 ms | 12,8 ms ⚠48% | timeouts 0 |
| Tap → Feedback | mid-mobile ×4 | 24 ms ⚠21% | 32,3 ms ⚠18% | timeouts 0 |
| Event Timing (input → paint kế tiếp) | desktop ×1 | – | 48 ms | mục < 16 ms không được báo → tính 16 ms (cận trên) |
| Event Timing | mid-mobile ×4 | – | 64 ms |  |
| E2E sender → 2 receiver | desktop ×1 | 290 ms | 540 ms | p99 548 ms · n 400 |

_Cách đọc: Tap→Feedback là thời gian từ lúc ngón tay chạm nút tới khi frame đầu của animation lên canvas; E2E là từ lúc bấm ở máy A tới khi máy B vẽ con số mới._

## 02 · Mượt

![fps](#chart-fps)

![main](#chart-main)

![pacing](#chart-pacing)

| Profile | Renderer | FPS presented | FPS rAF | FPS anim (player) | Dropped % | P95 / P99 / max interval | rAF stdev | Long tasks | Worst task | Main ms/frame |
|---|---|---|---|---|---|---|---|---|---|---|
| desktop ×1 | lottie-web SVG | 59,5 | 60 | 60,1 | 0% | 17,8 / 19,2 / 20,6 ⚠42% ms | 0,37 ms | 0 | 0 ms | 2,17 ms |
| desktop ×1 | lottie-web Canvas2D | 59,4 | 60 | 60 | 0% | 17,8 / 18,9 / 19,5 ⚠12% ms | 0,46 ms | 0 | 0 ms | 1,78 ms |
| desktop ×1 | ThorVG Canvas2D (main) | 59,4 | 60 | 60,1 | 0% | 17,6 / 17,8 / 22,5 ⚠37% ms | 0,45 ms | 0 | 0 ms | 2,54 ms ⚠18% |
| desktop ×1 | lottie-web Canvas2D in Worker (thay Skottie WebGL) | 59,9 | 60 | 60 | 0,2% | 17,5 / 18,7 / 33,1 ⚠28% ms | 0,37 ms | 0 | 0 ms | 0,33 ms |
| desktop ×1 | ThorVG Worker | 59,9 | 60,1 | 60 | 0,2% | 17,8 / 18,6 / 34,7 ⚠35% ms | 0,41 ms | 0 | 0 ms | 0,33 ms |
| mid-mobile ×4 | lottie-web SVG | 59,3 | 59,7 | 60,1 | 0,3% | 17,6 / 17,8 / 33,9 ⚠37% ms | 1,63 ms ⚠49% | 0 | 0 ms | 6,14 ms |
| mid-mobile ×4 | lottie-web Canvas2D | 59,4 | 59,8 | 60,1 | 0% | 17,5 / 17,7 / 24,8 ⚠30% ms | 1,44 ms ⚠56% | 1 | 61 ms ⚠39% | 3,78 ms ⚠18% |
| mid-mobile ×4 | ThorVG Canvas2D (main) | 59 | 59,7 | 60,1 | 0% | 17,8 / 18,3 / 19,4 ⚠14% ms | 2,07 ms ⚠29% | 0 | 0 ms | 4,14 ms ⚠12% |
| mid-mobile ×4 | lottie-web Canvas2D in Worker (thay Skottie WebGL) | 59,8 | 60 | 60 | 0,2% | 17,5 / 18,3 ⚠19% / 32,6 ⚠34% ms | 0,5 ms | 0 | 0 ms | 0,54 ms |
| mid-mobile ×4 | ThorVG Worker | 59,9 | 60 | 60 | 0,3% | 17,5 / 18,3 / 32,6 ⚠37% ms | 0,49 ms | 0 | 0 ms | 0,49 ms |

_Cách đọc: FPS cho biết bao nhiêu frame lên màn hình; P99 interval cho biết frame có đều không. FPS cao mà P99 cao = giật ngầm._

## 03 · Đúng

| Chỉ số | Giá trị (median) | Chi tiết |
|---|---|---|
| Sent / server rows | 200 / 200 | 200 reaction @ 20/s, 1 sender + 2 receiver |
| Lost / dup / order (sync) | 0 / 0 / 0 | so sánh với log server (GET /reacts/log) |
| Hội tụ sau tap cuối | 522 ms ⚠15% | cả 2 receiver đúng số |
| Offline recovery · receiver offline | 1.084 ms ⚠104% | 8 s offline, sender bấm 40 |
| Offline recovery · sender offline | 2.163 ms ⚠44% | tap trong lúc offline gửi lại khi online |
| Lost + dup sau offline | 0 |  |
| Multi-device consistency | 100% | số cuối mỗi receiver = log server |

_Cách đọc: 0 lost/dup/order nghĩa là mọi máy cuối cùng thấy đúng số người khác đã bấm; recovery là thời gian từ lúc có mạng lại tới khi các máy cùng một con số._

## 04 · Nhẹ

![cpu](#chart-cpu)

| Profile | Renderer | CPU idle | CPU active | CPU ngoài main | GPU proc active | main / worker / GPU ms/s | JS heap active | WASM | V8 workers | Peak RSS |
|---|---|---|---|---|---|---|---|---|---|---|
| desktop ×1 | lottie-web SVG | 3,4% ⚠29% | 21,8% | 8,7% ⚠14% | 16,4% ⚠12% | 130,5 / 0 / 102 ⚠12% | 22 MB ⚠16% | 0 MB | 18,3 MB ⚠29% | 403,1 MB |
| desktop ×1 | lottie-web Canvas2D | 3,8% ⚠21% | 17,8% | 7,1% | 19,3% ⚠17% | 106,8 / 0 / 119,3 ⚠17% | 22,2 MB | 0 MB | 19,9 MB ⚠10% | 352 MB ⚠11% |
| desktop ×1 | ThorVG Canvas2D (main) | 3,7% ⚠19% | 22,7% ⚠18% | 7,4% ⚠20% | 26,6% ⚠21% | 152,6 ⚠17% / 0,1 / 146,1 ⚠16% | 14,7 MB | 2,69 MB | 19,5 MB | 338,3 MB ⚠25% |
| desktop ×1 | lottie-web Canvas2D in Worker (thay Skottie WebGL) | 3,2% ⚠16% | 30,4% ⚠16% | 28,4% ⚠16% | 38,7% ⚠15% | 19,7 ⚠18% / 210,4 ⚠22% / 211,9 ⚠15% | 12,1 MB | 0 MB | 21,7 MB | 278,2 MB ⚠42% |
| desktop ×1 | ThorVG Worker | 3,4% ⚠12% | 30,2% ⚠13% | 28,1% ⚠13% | 35,8% ⚠14% | 20,1 ⚠12% / 236,9 ⚠16% / 188,1 ⚠14% | 12,1 MB | 4,31 MB | 11,8 MB | 334,8 MB ⚠35% |
| mid-mobile ×4 | lottie-web SVG | 79,1% | 94% | 57,3% | 12,9% ⚠10% | 366,8 / 0,1 / 80,6 | 20,6 MB | 0 MB | 19 MB ⚠13% | 335,8 MB ⚠20% |
| mid-mobile ×4 | lottie-web Canvas2D | 78,5% | 87,9% | 65,3% | 11,2% ⚠13% | 226,2 ⚠18% / 0,1 / 70,4 ⚠12% | 21,8 MB ⚠18% | 0 MB | 19 MB ⚠17% | 314,7 MB ⚠12% |
| mid-mobile ×4 | ThorVG Canvas2D (main) | 79% | 90% | 65,7% | 14,9% | 247,4 ⚠12% / 0,1 / 84,7 | 14,6 MB | 2,75 MB | 20 MB ⚠21% | 339,7 MB ⚠14% |
| mid-mobile ×4 | lottie-web Canvas2D in Worker (thay Skottie WebGL) | 78,9% | 98,6% | 95,4% | 26,3% ⚠40% | 32,2 ⚠56% / 147,4 ⚠54% / 138,9 ⚠46% | 12 MB | 0 MB | 22 MB | 325,9 MB ⚠22% |
| mid-mobile ×4 | ThorVG Worker | 78,6% | 95,9% | 92,9% | 22,4% | 29,5 / 142,3 / 112,7 | 12,1 MB | 4,19 MB | 11,1 MB | 356,8 MB |

### Leak: 200 lần play/destroy

![leak](#chart-leak)

| Profile | Renderer | Δ heap | Δ WASM | Δ DOM nodes | Δ listeners | Δ RSS | Canvas còn lại | Tăng lớn nhất |
|---|---|---|---|---|---|---|---|---|
| desktop ×1 | lottie-web SVG | 0 MB | 0 MB | 0 | 0 | -0,3 MB | 0 | 0% |
| desktop ×1 | lottie-web Canvas2D | 0,1 MB | 0 MB | 0 | 0 | -6,4 MB ⚠200% | 0 | 0,8% |
| desktop ×1 | ThorVG Canvas2D (main) | 0,1 MB | 0 MB | 0 | 0 | 5,4 MB ⚠207% | 0 | 0,8% |
| desktop ×1 | lottie-web Canvas2D in Worker (thay Skottie WebGL) | 0 MB | 0 MB | 0 | 0 | 8,9 MB ⚠339% | 0 | 0% |
| desktop ×1 | ThorVG Worker | 0 MB | 0 MB | 0 | 0 | 16,7 MB ⚠75% | 0 | 0% |
| mid-mobile ×4 | lottie-web SVG | 0 MB | 0 MB | 0 | 0 | -1,2 MB ⚠1.550% | 0 | 0% |
| mid-mobile ×4 | lottie-web Canvas2D | 0,1 MB | 0 MB | 0 | 0 | -6,8 MB ⚠278% | 0 | 0,8% |
| mid-mobile ×4 | ThorVG Canvas2D (main) | 0 MB | 0 MB | 0 | 0 | -8,9 MB ⚠170% | 0 | 0% |
| mid-mobile ×4 | lottie-web Canvas2D in Worker (thay Skottie WebGL) | 0 MB | 0 MB | 0 | 0 | 13,3 MB ⚠68% | 0 | 0% |
| mid-mobile ×4 | ThorVG Worker | 0,1 MB | 0 MB | 0 | 0 | 8,9 MB ⚠139% | 0 | 0,8% |

### Network

| Chỉ số | Giá trị |
|---|---|
| REACT request/s khi bấm 20/s | 1,91 |
| Bytes / reaction (mọi device, wire + HTTP pull) | 782,3 B |
| Bytes / reaction / device | 260,8 B |

_Cách đọc: CPU % là phần trăm một nhân; “ngoài main” là CPU của process trang trừ thời gian main thread bận (worker, compositor, raster)._

## 05 · Scalability

![scaleD](#chart-scaleD)

![scaleM](#chart-scaleM)

![rss](#chart-rss)

| Profile | Renderer | ×1 fps | ×5 fps | ×10 fps | ×12 fps | ×20 fps | ×40 fps | ×50 fps | long tasks ×max | refused ×max | peak RSS ×max | Điểm gãy |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| desktop ×1 | lottie-web SVG | 59,6 | 60 | 60 | 60 | 60 | 59,6 | 59,6 | 0 | 10 | 431 MB | không gãy tới ×50 (vẽ 40) |
| desktop ×1 | lottie-web Canvas2D | 60 | 60 | 60 | 60 | 59,8 | 59,6 | 59,8 | 0 | 10 | 345,2 MB ⚠12% | không gãy tới ×50 (vẽ 40) |
| desktop ×1 | ThorVG Canvas2D (main) | 60 ⚠27% | 60 | 59,9 | 60,1 | 59,9 | 60,1 | 59,5 | 0 | 10 | 283,3 MB | không gãy tới ×50 (vẽ 40) |
| desktop ×1 | lottie-web Canvas2D in Worker (thay Skottie WebGL) | 59,9 | 60 | 60 | 60 | 59,9 | 60,1 | 59,9 | 0 | 10 | 299,9 MB ⚠15% | không gãy tới ×50 (vẽ 40) |
| desktop ×1 | ThorVG Worker | 59,9 | 60,1 | 60 | 60 | 60 | 59,9 | 59,9 | 0 | 10 | 302,1 MB ⚠11% | không gãy tới ×50 (vẽ 40) |
| mid-mobile ×4 | lottie-web SVG | 59,4 | 60 | 59,8 | 59,8 | 59,5 | 57,6 | 57 | 0 | 10 | 444,8 MB | không gãy tới ×50 (vẽ 40) |
| mid-mobile ×4 | lottie-web Canvas2D | 59,8 | 59,8 | 59,8 | 59,8 | 59,5 | 58 | 59,1 | 0 | 10 | 360,4 MB ⚠14% | không gãy tới ×50 (vẽ 40) |
| mid-mobile ×4 | ThorVG Canvas2D (main) | 60 | 59,9 | 59,9 | 59,9 | 59,8 | 59,8 | 59,6 | 0 | 10 | 286,3 MB | không gãy tới ×50 (vẽ 40) |
| mid-mobile ×4 | lottie-web Canvas2D in Worker (thay Skottie WebGL) | 59,9 | 60 | 60,1 | 59,9 | 59,9 | 60 | 59,8 | 0 | 10 | 303,6 MB ⚠17% | không gãy tới ×50 (vẽ 40) |
| mid-mobile ×4 | ThorVG Worker | 60 | 60,2 | 60 | 59,9 | 60 | 60 | 60 | 0 | 10 | 330,1 MB ⚠11% | không gãy tới ×50 (vẽ 40) |

_Cách đọc: điểm gãy là số animation đồng thời đầu tiên mà trang rớt dưới 50 fps hoặc có long task. Renderer giới hạn 40 play nhỏ cùng lúc (SMALL_CAP): ở ×50 phần dư bị từ chối (refused) và hiện icon tĩnh._

## Lab · workload của bench renderer 23/11 (deck slide 33)

![lab](#chart-lab)

Cùng clip với bench cũ: **heart/effect.json** (hiệu ứng lớn, 1 MB JSON), 64 px, **DPR 2**, ×12 và ×40, 5 s mỗi mức, desktop ×1, chạy qua renderer của app (cap 40 play nhỏ).

| Renderer | ×12 Play FPS (player) | ×40 Play FPS (player) | ×12 FPS lên màn hình | ×40 FPS lên màn hình | ×40 dropped | ×40 P99 / max interval | ×40 main ms/frame | ×40 worker ms/s | ×40 long tasks | ×40 CPU renderer | ×40 peak RSS |
|---|---|---|---|---|---|---|---|---|---|---|---|
| lottie-web SVG | 60,2 | 34,3 | 55,9 | 29,1 | 43,5% ⚠14% | 56,8 ⚠11% / 100,4 ⚠19% ms | 30,97 ms | 0 | 1 | 125,3% | 902,8 MB |
| lottie-web Canvas2D | 60,4 ⚠13% | 50,1 | 56,6 ⚠14% | 43 | 11,2% ⚠33% | 32,1 ⚠17% / 90,8 ⚠22% ms | 19,83 ms | 0 | 0 | 111,2% | 828,7 MB |
| ThorVG Canvas2D (main) | 60,1 | 57,7 | 58 | 59,1 | 1,7% ⚠18% | 19,8 ⚠32% / 94,1 ⚠10% ms | 14,09 ms | 0 | 0 | 90,1% | 339,1 MB ⚠25% |
| lottie-web Canvas2D in Worker (thay Skottie WebGL) | 60 | 59,8 | 59,8 | 59,8 | 0,3% | 20,5 / 27,3 ⚠732% ms | 0,51 ms | 1.411,4 ⚠12% | 0 | 155,6% | 644,1 MB ⚠27% |
| ThorVG Worker | 60 | 59,9 | 59,3 | 59,9 | 0% | 21,5 ⚠18% / 22 ⚠63% ms | 0,47 ms | 1.213,2 | 0 | 134,1% | 448,4 MB |

_Cách đọc: Play FPS là số frame player tự báo; FPS lên màn hình đọc từ Chrome trace (Display::DrawAndSwap). Bench 23/11 chỉ có Play FPS, 1 lượt × 3 s; ở đây 3 run × 5 s, số = median._

## Storm · 12 thiết bị × 15/s = 180 reaction/s (deck slide 35)

ThorVG Worker, desktop ×1. 12 thành viên khác bấm reaction lên 24 tin nhắn của chính người xem trong 10 s (cửa sổ full màn hình; tin trên màn hình: 20/24). Lượt 1 đo CPU, frame, RSS. Lượt 2 chạy lại cùng storm, chụp footprint mỗi 3 s (memory dump tốn CPU nên tách khỏi lượt 1).

| Chỉ số | Idle 10 s | Storm 180/s | Ghi chú |
|---|---|---|---|
| CPU process trang (% một nhân) | 3,9% ⚠21% | 84,7% |  |
| CPU GPU process | 1,5% ⚠47% | 41,3% |  |
| CPU ngoài main (worker, compositor, raster) | – | 70,2% | process trang trừ main thread |
| main / worker / GPU ms/s | – | 140,5 / 556,1 ⚠13% / 235,1 | trace |
| FPS lên màn hình | 60 | 58,1 | mục tiêu ≥ 50 |
| Dropped · P99 / max interval | – | 1% · 20,1 ⚠10% / 85,4 ⚠41% ms |  |
| Long tasks · worst | 0 | 0 · 0 ms | > 50 ms |
| Main ms/frame | – | 2,34 ms |  |
| Footprint toàn Chrome | 506,4 MB | 742,9 MB | sau storm: 649,3 MB |
| Footprint process trang · GPU | 198,3 MB · 86,9 MB ⚠19% | 263,6 MB · 195,3 MB | mẫu footprint lớn nhất trong storm |
| V8 main · V8 workers | 21,9 MB ⚠30% · 22 MB | 23,9 MB · 34 MB |  |
| Peak RSS (trang + GPU) | 330,3 MB ⚠15% | 496,6 MB ⚠13% | macOS RSS, đếm cả trang dùng chung |
| Reaction gửi / server lưu | – | 1.800 / 1.800 | không lượt nào bị từ chối = không chạm rate limit |
| Animation nhận đã chạy | – | 92 | coalescing + receive budget: phần lớn tap chỉ cập nhật số |

_Cách đọc: footprint là bộ nhớ thật của process (không đếm trùng trang dùng chung như RSS)._

## Cập nhật slide (deck “Reaction cho nhóm đông trên Zalo PC (1).pptx”)

Số slide trong prompt lệch so với deck (bản 19/12, 40 slide): prompt 27→deck 32, 28→33, 29→34, 30→35.

### Deck slide 31 · Test Environment & Scenarios

Footer mới: “Chrome 159.0.8154.110 · 60 Hz · DPR 1 (lab: DPR 2) · Apple M1 8 core · web build (Chrome thật, headed) · 3 run, median · kịch bản synthetic”.

| Dòng trên slide | Đã đo như thế nào (lần này) |
|---|---|
| Renderer benchmark | lab: heart/effect.json 64 px, DPR 2, ×12 / ×40; thêm smooth ×10 và scale ×1/5/10/12/20/40/50 với icon 40 px |
| Sender burst | 200 tap @ 20/s qua nút picker thật |
| Multi-device sync | 1 sender + 2 receiver (web) — chưa phải 9 thiết bị; desktop (Electron) chưa chạy trong bench này |
| Reaction storm | 12 thiết bị × 15/s = 180/s lên 24 tin nhắn, 10 s |
| Offline recovery | receiver và sender offline 8 s, 40 tap trong lúc offline |
| Resource lifecycle | idle 10 s vs ×10 và vs storm; play/destroy 200 vòng |


### Deck slide 32 · Stable vs unstable (thay minh hoạ bằng số đo, desktop ×1, ×10)

| Renderer | FPS | Dropped | P99 interval | Max interval |
|---|---|---|---|---|
| lottie-web SVG | 59,5 | 0% | 19,2 ms | 20,6 ms |
| lottie-web Canvas2D | 59,4 | 0% | 18,9 ms | 19,5 ms |
| ThorVG Canvas2D (main) | 59,4 | 0% | 17,8 ms | 22,5 ms |
| lottie-web Canvas2D in Worker (thay Skottie WebGL) | 59,9 | 0,2% | 18,7 ms | 33,1 ms |
| ThorVG Worker | 59,9 | 0,2% | 18,6 ms | 34,7 ms |

### Deck slide 33 · Benchmark 5 renderer (Play FPS theo số reaction cùng lúc)

Số lấy từ **lab** (cùng workload với bench 23/11: heart/effect.json, 64 px, DPR 2), desktop ×1.

| Renderer | ×12 Play FPS | ×40 Play FPS | ×40 FPS lên màn hình | ×40 main ms/frame | ×40 frame bị bỏ | ×40 long tasks |
|---|---|---|---|---|---|---|
| lottie-web SVG | 60,2 | 34,3 | 29,1 | 30,97 ms | 43,5% | 1 |
| lottie-web Canvas2D | 60,4 | 50,1 | 43 | 19,83 ms | 11,2% | 0 |
| ThorVG Canvas2D (main) | 60,1 | 57,7 | 59,1 | 14,09 ms | 1,7% | 0 |
| lottie-web Canvas2D in Worker (thay Skottie WebGL) | 60 | 59,8 | 59,8 | 0,51 ms | 0,3% | 0 |
| ThorVG Worker | 60 | 59,9 | 59,9 | 0,47 ms | 0% | 0 |

Icon nhỏ (center.json 40 px, DPR 1, bảng Scalability) thì cả 5 renderer giữ ~60 fps tới ×40: khác biệt chỉ còn ở main ms/frame.

Hàng “Skottie WebGL” đổi thành “lottie-web Canvas2D in Worker (thay Skottie WebGL)” (Skottie chưa tích hợp vào app). Footer mới: “heart/effect.json 64 px · Chrome 159.0.8154.110 · 60 Hz · DPR 2 · 8 core · 3 run × 5 s mỗi ô, median · 2026-12-19 · trace Chrome”.

### Deck slide 34 · Cột ACTUAL + STATUS

| Metric | Target | Actual | Status |
|---|---|---|---|
| Tap-to-Feedback | < 200 ms | 12,8 ms (p95) | ĐẠT |
| E2E Latency P95 | ≤ 1 s | 540 ms | ĐẠT |
| 20 taps/s | ≤ 2 req/s | 1,91 req/s | ĐẠT |
| Lost / Duplicate | 0 trong test | 0 / 0 (order 0) | ĐẠT |
| Offline Recovery | ≤ 5 s (tạm) | 2.163 ms | ĐẠT |
| Multi-device Consistency | 100% trong test | 100% | ĐẠT |

### Deck slide 35 · CPU / Memory / Scalability (desktop ×1, ThorVG Worker vs lottie-web SVG)

| Ô trên slide | ThorVG Worker | lottie-web SVG | Ghi chú |
|---|---|---|---|
| mainMsPerS · workerMsPerS | 20,1 · 236,9 | 130,5 · 0 | ×10 animation |
| Baseline vs Active (CPU renderer) | 3,4% → 30,2% | 3,4% → 21,8% | idle 10 s vs ×10 animation |
| Baseline vs Storm (CPU trang · GPU) | 3,9% → 84,7% · GPU 1,5% → 41,3% | – | idle 10 s vs storm 180/s |
| Worker overhead (CPU ngoài main) | 28,1% (≈ 14,1% mỗi worker × 2) | 8,7% | ngoài main gồm cả compositor/raster, nên “mỗi worker” là cận trên |
| Tổng CPU khi animate (main + worker + GPU) | 445 ms/s | 233 ms/s | median từng phần rồi cộng; ms/s ≈ % core × 10 |
| JS Heap · WASM · V8 workers | 12,1 · 4,31 · 11,8 MB | 22 · 0 · 18,3 MB |  |
| Peak process memory (footprint) | 263,6 MB trang · 742,9 MB toàn Chrome (storm) | – | idle: 492,9 MB toàn Chrome; RSS ×10: 334,8 vs 403,1 MB |
| Play/Destroy test | 200 vòng: tăng 0% | tăng 0% | heap/WASM/DOM/listener lớn nhất |
| Stress test storm | 58,1 fps · dropped 1% · 0 long task | – | 180 reaction/s, 10 s |
| Stress / điểm gãy | không gãy tới ×50 (vẽ 40, cap) | không gãy (vẽ 40, cap) | FPS ≥ 50, 0 long task |


## Insight

Mỗi insight: **Phát hiện** (có số, trỏ tới bảng trên) → **Vì sao** (bằng chứng) → **Ảnh hưởng tới user** → **Hành động** (owner · ưu tiên). Số là median 3 run, desktop ×1 nếu không ghi khác.

### 1 · Worker giữ main thread rảnh: tiết kiệm 1,8 ms/frame, đổi lại tổng CPU gần gấp đôi

- **Phát hiện.** Main ms/frame khi 10 animation chạy: ThorVG Worker **0,33 ms**, lottie-web SVG **2,17 ms**, Canvas2D **1,78 ms**, ThorVG main **2,54 ms** (bảng 02 · Mượt). Worker trả lại **1,84 ms/frame** so với SVG (ít hơn 6,6×); ở mid-mobile ×4 là 0,49 ms so với 6,14 ms (ít hơn 12,5×). Đổi lại, CPU ngoài main của process trang là **28,1 %** một nhân so với **8,7 %** của SVG (+19,4 điểm), GPU process **35,8 %** so với 16,4 %. Cộng main + worker + GPU (bảng 04 · Nhẹ, cột ms/s): ThorVG Worker **445 ms/s**, SVG **233 ms/s**, Canvas2D 226 ms/s. Tức tổng CPU ≈ **1,9×**.
- **Vì sao.** Không phải do ThorVG: lottie-web Canvas2D chạy cùng scene trong worker (`lottie-worker`) cũng tốn 442 ms/s, trong khi chính lottie-web Canvas2D trên main chỉ tốn 226 ms/s. Chi phí đi theo đường **OffscreenCanvas trong worker**: mỗi animation có canvas riêng được chuyển sang worker (`frontend/src/renderer/lib/reaction-anim/engines/thorvg-worker-renderer.ts:174`, `transferControlToOffscreen`), và mỗi frame của mỗi canvas được commit qua GPU process (GPU ms/s 188–212 so với 102–119 ở main). Giả thuyết **chưa kiểm chứng**: canvas 2D trong worker được raster trên CPU rồi upload. Cần một trace `disabled-by-default-gpu` để xác nhận.
- **Ảnh hưởng tới user.** Tốt: scroll, gõ phím và tap vẫn mượt khi đang có reaction chạy (0 long task, main còn > 16 ms mỗi frame). Xấu: khi có nhiều reaction chạy, máy laptop tốn pin hơn và quạt có thể quay sớm hơn. Mức này chưa đo bằng watt (TBD: cần `powermetrics` trong lúc chạy smooth).
- **Hành động.** (a) Trace GPU để biết raster đang chạy ở CPU hay GPU. (b) Nếu do CPU raster: thử gộp các play nhỏ vào **một canvas atlas cho mỗi worker** để chỉ commit một lần mỗi frame thay vì N lần. (c) Đo pin bằng `powermetrics`. · Owner: FE Reaction · **P2**, không chặn ship.

### 1b · Với hiệu ứng lớn (workload slide 33), main thread không chịu nổi ×40; Worker vẫn 60 fps nhưng tốn khoảng 1,2 nhân

- **Phát hiện.** Lab chạy cùng clip với bench ngày 23/11 (`heart/effect.json`, 1 MB JSON, 64 px, DPR 2). Ở ×40, FPS lên màn hình: lottie-web SVG **29,1**, Canvas2D **43,0**, ThorVG main **59,1**, lottie-web trong Worker **59,8**, ThorVG Worker **59,9**. Main ms/frame ở ×40: **31,0 / 19,8 / 14,1 ms** cho ba renderer vẽ trên main, so với **0,47 ms** của ThorVG Worker. Frame bị bỏ: SVG 43,5 %, Canvas2D 11,2 %, ThorVG Worker 0 %. Ở ×12, cả 5 renderer vẫn ≥ 55 fps.
- **Vì sao.** Clip effect là 512×512, 180 frame, 3 767 keyframe; nặng gấp khoảng 140 lần icon `center.json` (7,5 KB) mà bảng Mượt/Scale dùng. Vẽ trên main thì mỗi frame cộng thêm 14–31 ms, vượt ngân sách 16,7 ms của một vsync. Worker chuyển phần vẽ này đi: worker ms/s ở ×40 là **1 213 ms/s** (khoảng 1,2 nhân, chia cho các worker trong pool).
- **So với bench 23/11.** Số mới cao hơn nhiều (ví dụ SVG ×40: 34 Play FPS so với 5,2). Bench cũ là một harness riêng (`lab.js`, tự vẽ trong mỗi rAF, 1 lượt × 3 s, Chrome 157). Bench mới đi qua renderer của app, có Chrome trace, 3 run × 5 s, Chrome 159. **Chưa tách được** phần chênh lệch nào do harness và phần nào do Chrome, nên slide 33 nên dùng số mới và ghi rõ nguồn.
- **Ảnh hưởng tới user.** Khi nhiều hiệu ứng lớn chạy cùng lúc (long press, nhóm đông), renderer vẽ trên main sẽ làm cả trang giật; ThorVG Worker thì không.
- **Hành động.** Thay số trên slide 33 bằng số lab mới. Thông điệp vẫn đúng chiều ("main không chịu nổi ×40, Worker giữ 60"), nhưng câu "main sụp từ ×12" **không còn đúng** và cần bỏ. · Owner: người trình bày · **P1** (trước buổi thuyết trình).

### 2 · Không renderer nào "FPS cao mà pacing kém" đáng kể; worker có một frame trễ khoảng mỗi 10 s

- **Phát hiện.** Cả 5 renderer có FPS presented 59,4–59,9 và P99 interval 17,8–19,2 ms (≤ 2 vsync = 33,4 ms). Khác biệt nằm ở **max interval**: hai renderer worker 33,1 / 34,7 ms (một run lên 43,5 ms), ba renderer main 19,5–22,5 ms. Trong raw, renderer worker trình chiếu đủ **599–600/600 frame** nhưng có **1–2 frame trễ** mỗi 10 s (`displayDropped`), và `presentedGapOver2Vsync` = 1 ở 3/6 run worker. Renderer main trình chiếu ít hơn (**593–598 frame**) nhưng không có khoảng trống nào dài hơn 2 vsync.
- **Vì sao.** Frame của worker đến compositor theo đường riêng (commit OffscreenCanvas), không đi cùng frame của main. Thỉnh thoảng một commit lỡ deadline của vsync nên frame đó hiện chậm một nhịp. Ở đường main, frame bị bỏ sẽ bị bỏ đều hơn (fps thấp hơn một chút) nhưng không tạo khoảng trống dài.
- **Ảnh hưởng tới user.** Một frame trễ 16 ms mỗi khoảng 10 s ở icon 40 px là không nhìn thấy được. FPS 60 của worker là thật, không phải con số "đẹp giả".
- **Hành động.** Chưa cần làm gì. Đưa "max interval" vào slide 28 cạnh FPS, để thông điệp "FPS đo tốc độ, pacing đo độ đều" có số minh hoạ. · Owner: người trình bày · **P3**.

### 3 · Máy yếu (×4): lottie-web SVG tụt nhiều nhất; chưa tìm thấy điểm gãy vì cap 40 chặn trước

- **Phát hiện.** Main ms/frame từ ×1 lên ×4: SVG **2,17 → 6,14 ms** (+183 %), Canvas2D 1,78 → 3,78, ThorVG main 2,54 → 4,14, ThorVG Worker 0,33 → 0,49. Ở bảng scale ×4, chỉ SVG và Canvas2D tụt: ×40 còn **57,6 fps** và **58,0 fps** (ở ×1 là 59,6), trong khi ThorVG Worker giữ **60 fps** ở mọi N. Long task khi animate ×4: duy nhất lottie-web Canvas2D có 1 cái (median, worst 61 ms). Mọi renderer vẫn ≥ 50 fps và 0 long task tới ×50.
- **Vì sao.** Renderer chỉ vẽ tối đa **40 play nhỏ** cùng lúc (`SMALL_CAP = 40`, `frontend/src/renderer/lib/reaction-anim/core/renderer.ts:66`; phần dư bị từ chối ở `core/play-book.ts:65` và hiện icon tĩnh). Vì vậy ở ×50 chỉ có 40 animation thật sự được vẽ (cột "refused ×max" = 10). Điểm gãy **thật** của renderer nằm phía trên 40 và bench này không đo tới đó.
- **Giới hạn của ×4.** CDP throttling làm chậm main thread của trang nhưng **không làm chậm worker theo cùng tỉ lệ**: worker ms/s của ThorVG Worker là 237 ở ×1 và 142 ở ×4 (không tăng 4×). Do đó số ×4 của hai renderer worker là **lạc quan**. Cần đo trên máy yếu thật.
- **Ảnh hưởng tới user.** Trên máy yếu, ở một nhóm chat có ≥ 40 reaction cùng lúc, lottie-web SVG sẽ khiến app khựng nhẹ (~57 fps), còn ThorVG Worker thì không. Khi vượt 40, người dùng thấy icon tĩnh thay vì animation; đây là thiết kế có chủ đích.
- **Hành động.** (a) Chạy riêng scale với `smallCap` nâng lên (ví dụ 80/120, qua `limit()` của renderer) để tìm điểm gãy thật; số này là **TBD** cho tới khi đo. (b) Chạy stress trên một máy Windows/Intel tầm trung thật thay vì ×4. · Owner: FE Reaction · **P2**.

### 4 · Không có leak JS/WASM/DOM sau 200 play/destroy; RSS của worker dao động 8–27 MB nhưng không tăng đều

- **Phát hiện.** Ở cả 30 ô leak (5 renderer × 2 profile × 3 run): Δ JS heap ≤ 0,1 MB, Δ WASM 0, Δ DOM node 0, Δ listener 0, canvas còn lại 0 (bảng Leak). Δ RSS: renderer main dao động −9 → +5 MB. Renderer worker luôn dương: ThorVG Worker desktop **+16,7 / +14,2 / +26,8 MB**, mid ×4 +20,2 / +8,9 / +7,8 MB. Tuy vậy, RSS sau 200 lần **có lúc thấp hơn** lúc 100 lần (desktop r3: 248,6 → 239,1 MB; lottie-worker desktop r1: 260,9 → 252,4 MB).
- **Vì sao.** Mỗi worker giữ sẵn các clip đã nạp (giới hạn bằng `maxLoaded`, `thorvg-worker-renderer.ts`, hàm `limit()`) và một vùng nhớ WASM không trả lại cho OS. RSS tăng lúc đầu rồi đi ngang là dấu hiệu của cache đã đầy, không phải leak. Heap V8 của worker (cột "V8 workers") cũng giữ ổn định ở 11–12 MB.
- **Ảnh hưởng tới user.** Không thấy rò rỉ có thể làm app phình theo thời gian. RSS cao hơn khoảng 15–25 MB là chi phí cố định của worker.
- **Hành động.** Chạy soak test **2 000 play/destroy** và vẽ RSS theo thời gian để xác nhận RSS đi ngang. Với 200 vòng thì chưa đủ để khẳng định. · Owner: FE Reaction · **P3**.

### 5 · Đúng: 0 lost / 0 dup / 0 sai thứ tự; recovery đạt nhưng phía sender chậm hơn và dao động nhiều

- **Phát hiện.** 3 run × 200 reaction @ 20/s × 2 receiver = **1 200 lần nhận**: lost 0, dup 0, order 0, consistency 100 % (bảng 03 · Đúng). Sau offline 8 s (3 run × 2 chiều × 40 tap): lost + dup 0, `offlineEffective` true ở cả 6 lần. Recovery khi **receiver** offline: 1 510 / 1 084 / 381 ms. Khi **sender** offline: 1 362 / 2 163 / 2 323 ms. Median của giá trị lớn nhất mỗi run là **2 163 ms** (≤ 5 000 ms, target tạm ⚑).
- **Vì sao sender chậm hơn.** Khi offline, tap của sender nằm trong outbox local: lane chỉ gửi khi đang online (`transmit` trả `false` khi `!up`, `frontend/src/renderer/features/chat/application/reactions/page-reacts.ts:161`). Lane chỉ nối lại sau khi getDifference xong (`page-reacts.ts:262-266`). Sau đó mới tới REACT → server → SIGNAL → receiver pull: hai chặng mạng. Phía receiver chỉ có một chặng (pull). Dao động 381–1 510 ms phía receiver **chưa có bằng chứng nguyên nhân** (TBD: trace thời điểm reconnect socket so với `caughtUp`).
- **Lỗi ở client hay server?** Không có lỗi: cả hai đều đạt 0. Log server (`GET /reacts/log`) khớp với số cuối trên mỗi receiver ở mọi run.
- **Ảnh hưởng tới user.** Người vừa có mạng lại sẽ thấy reaction của mình xuất hiện ở máy người khác sau khoảng 2 s, không mất cái nào.
- **Hành động.** Chốt target offline recovery (hiện 5 s là target tạm). Nếu muốn ≤ 1 s thì cần trace đường reconnect → getDifference → REACT. · Owner: PO chốt target, FE Reaction trace · **P3**.

### 6 · Tap → Feedback 12,8 ms, nhưng Event Timing (tap → paint) là 48 ms: cả hai vẫn xa ngưỡng 200 ms

- **Phát hiện.** Mốc `bench:feedback` (lúc frame đầu của animation được vẽ): p50 9,6 ms, p95 **12,8 ms** (từng run: 12,6 / 18,8 / 12,8). Ở ×4 là p95 32,3 ms. Event Timing của chính lần click (input → paint kế tiếp, cách đo kiểu INP): p95 **48 ms** ở desktop, **64 ms** ở ×4. Cả 30/30 mẫu đều được báo, không mẫu nào bị tính 16 ms mặc định.
- **Vì sao hai số khác nhau.** `bench:feedback` được đánh dấu khi worker báo "đã vẽ frame đầu" (`frontend/src/renderer/lib/reaction-anim/bench/bench-api.ts:72`), còn Event Timing kéo dài tới lúc trang **paint** sau handler của click (React render picker/pill). Pixel thật lên màn hình nằm giữa hai mốc này. Phần 48 ms là chi phí xử lý tap của UI, không phải của renderer.
- **Ảnh hưởng tới user.** Tap cho cảm giác tức thì (dưới 100 ms ở cả hai profile).
- **Hành động.** Trên slide, ghi cả hai số: "Feedback 13 ms · INP 48 ms". Nếu cần giảm 48 ms thì trace một lần tap để xem React render tốn bao nhiêu. · Owner: FE Reaction · **P3**.

### 7 · Nhẹ: idle CPU ~3,4 % không phụ thuộc renderer; mạng ≤ 2 req/s nhờ gộp batch mỗi 500 ms

- **Phát hiện.** Idle CPU 10 s: 3,2–3,8 % một nhân ở **cả 5 renderer**, dưới target tạm 5 % nhưng sát ngưỡng. Mạng: **1,91 req/s** khi bấm 20 tap/s; **782 B/reaction** tính cho mọi device (261 B mỗi device).
- **Vì sao.** Idle CPU gần như bằng nhau giữa các renderer, nên nó không đến từ renderer (lúc idle không có animation nào chạy) mà từ phần còn lại của trang. Nguồn cụ thể là **TBD** (cần trace idle 10 s). Request/s bị chặn ở 2 vì lane gộp tap và flush mỗi `REACT_FLUSH_MS = 500` (`frontend/src/shared/limits.ts:51`).
- **Ảnh hưởng tới user.** Không ảnh hưởng thấy được; chỉ tốn pin rất ít khi app mở mà không làm gì.
- **Hành động.** Trace idle 10 s để tìm timer hoặc polling còn chạy. · Owner: FE · **P3**.

### 8 · So với lần đo trước

Chưa có raw nào cùng harness trước lần này: các file `raw-2026-12-18T09-0*`/`09-1*` là smoke test, không đủ ô. Vì vậy **không có so sánh** (`--baseline` để trống). Lần đo sau dùng `--baseline=bench-results/raw-2026-12-18T09-21-27.json`.

### 9 · Storm 180 reaction/s: vẫn 58 fps, 0 long task; đổi lại CPU trang khoảng 85 % và footprint +236 MB

- **Phát hiện.** 12 thiết bị × 15/s lên 24 tin nhắn của người xem, 10 s, 3 run (bảng Storm). Server lưu đủ **1 800/1 800** reaction. FPS lên màn hình **58,1** (58,1 / 58,3 / 58,0), dropped 1 %, P99 20,1 ms, **0 long task**, main 2,34 ms/frame. Chỉ khoảng **92** animation nhận thực sự chạy trên 1 800 tap. CPU process trang **3,9 % → 84,7 %**, GPU process 1,5 % → 41,3 %, worker 556 ms/s. Footprint toàn Chrome **506 → 743 MB** lúc cao nhất (process trang 198 → 264 MB, GPU 87 → 195 MB), còn 649 MB sau storm 2 s.
- **Vì sao.** Mọi tap đều cập nhật số đếm, nhưng animation đi qua coalescing (mỗi pill chỉ giữ lượt mới nhất) và receive budget (32 play nhỏ cùng lúc), nên chỉ khoảng 5 % số tap thành animation. Phần CPU còn lại đến từ việc áp 180 event/s vào state, các lần pull, và worker vẽ những animation được phép chạy.
- **Ảnh hưởng tới user.** Nhóm đông bấm dồn dập: app vẫn mượt, số đếm đúng, nhưng máy laptop sẽ tốn pin và nóng trong lúc storm (khoảng 0,85 nhân cho trang + 0,4 nhân cho GPU).
- **Hành động.** Đây là số "storm" mà slide 35 đang để "Chưa đo": điền vào. Sau ship, nếu cần giảm CPU thì xem lại receive budget 32 trên máy pin (power ladder: REDUCED = 12). · Owner: FE Reaction · **P3**.
- **Lưu ý đo.** Lần smoke đầu tiên (ngay sau khi build) cho 46,6 fps và 1 long task 100 ms; 3 run sau đó cho 58 fps. Lần smoke **không** được tính vào median. Nguyên nhân khả dĩ: Defender/Spotlight quét bản build mới (load cao ngay sau build, như lúc 15:03), nhưng chưa có bằng chứng trực tiếp. Lab và storm chạy lúc 15:12–15:35 trong khi Defender dùng khoảng 80 % một nhân. Số lab khớp với lần smoke chạy lúc load thấp (SVG ×40: 28,6 so với 27,4–29,4 fps), nên mức tải này không làm đổi kết quả.

### Ô lệch giữa run > 10 %: giá trị từng run (không bỏ run nào)

Lần chạy lại (19/12 15:03) bị huỷ vì máy bị tải nặng (load average 26,8 do Defender + Spotlight index bản build mới), và stack test bị một session khác stop/start giữa chừng. Kết quả lần đó để riêng ở `bench-results/discarded-rerun-loaded-2026-12-19T08-03-45.json`, **không dùng**. Các ô dưới đây giữ nguyên 3 run. Không ô nào đổi status nếu lấy giá trị xấu nhất.

| Ô | Run 1 · Run 2 · Run 3 | Target | Xấu nhất vẫn đạt? |
|---|---|---|---|
| Tap→Feedback p95, desktop | 12,6 · 18,8 · 12,8 ms | < 200 | ✔ |
| Offline recovery (max 2 chiều) | 1 510 · 2 163 · 2 323 ms | ≤ 5 000 ⚑ | ✔ |
| Idle CPU ThorVG Worker | 3,7 · 3,4 · 3,3 % | < 5 ⚑ | ✔ |
| Idle CPU lottie-web SVG | 2,7 · 3,7 · 3,4 % | < 5 ⚑ | ✔ |
| CPU active ThorVG Worker | 31,2 · 30,2 · 27,3 % | – | – |
| Main ms/frame ThorVG Worker | 0,33 · 0,34 · 0,30 ms | ≤ 4 ⚑ | ✔ |
| Main ms/frame ThorVG main | 2,54 · 2,66 · 2,21 ms | ≤ 4 ⚑ | ✔ |
| Main ms/frame Canvas2D ×4 | 3,78 · 3,96 · 3,27 ms | ≤ 4 ⚑ | ✔ |
| Main ms/frame ThorVG main ×4 | 3,82 · 4,14 · 4,33 ms | ≤ 4 ⚑ | ✖ 2/3 run (chỉ renderer so sánh; renderer chính là 0,49 ms) |

Run 1 chạy ngày 18/12 16:21–16:41. Run 2 (một phần) và run 3 chạy ngày 19/12 14:28–15:02, sau khi stack test bị dừng giữa chừng hôm 18/12 và được resume. CPU của các run 19/12 không cao hơn run 18/12, nên không có dấu hiệu bị tải ngoài.


## Môi trường & giới hạn

| Mục | Giá trị |
|---|---|
| Máy | Apple M1 · 8 core |
| Chrome | 159.0.8154.110 (channel chrome, headed) |
| GPU | ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version) |
| Màn hình | 60 Hz · DPR 1 |
| Runs | 3 mỗi ô; số = median, ⚠ = lệch giữa run > 10% |
| Profiles | desktop ×1 (CDP setCPUThrottlingRate 1), mid-mobile ×4 (CDP setCPUThrottlingRate 4) |

### Sanity check

| Kiểm tra | Giá trị | Đạt |
|---|---|---|
| refreshHz đúng màn hình | 60 | ✔ |
| Lệch giữa run ≤ 10% | desktop/lottie-svg/idleCpu 29,4%; desktop/lottie-canvas/idleCpu 21,1%; desktop/thorvg-main/mainMsFrame 17,7%; desktop/thorvg-main/activeCpu 18,1%; desktop/thorvg-main/idleCpu 18,9%; desktop/lottie-worker/activeCpu 15,8%; desktop/lottie-worker/idleCpu 15,6%; desktop/thorvg-worker/activeCpu 12,9%; desktop/thorvg-worker/idleCpu 11,8%; mid-mobile/lottie-canvas/mainMsFrame 18,3%; mid-mobile/thorvg-main/mainMsFrame 12,3% | ✖ |
| Idle CPU < 5% | lottie-svg 3,4%; lottie-canvas 3,8%; thorvg-main 3,7%; lottie-worker 3,2%; thorvg-worker 3,4% | ✔ |
| sent = số trigger; e2e.n = sent × receivers − lost | sent 200, rows 200, e2e.n 400, lost 0 | sent 200, rows 200, e2e.n 400, lost 0 | sent 200, rows 200, e2e.n 400, lost 0 | ✔ |
| offlineEffective: true | true, true, true, true, true, true | ✔ |
| Không có ô ✖ / skipped | không | ✔ |
| Power ladder = full (không tự giảm hiệu ứng) | full (ladder off) | ✔ |

### Giới hạn đo

- ×4 là CDP CPU throttling trên tab, không phải máy yếu thật; nó làm chậm main thread của trang. Worker có bị chậm theo hay không được đọc ra từ worker ms/s ×1 vs ×4 (bảng Nhẹ), không giả định.
- CPU process % ở ×4 KHÔNG dùng được: chính cơ chế throttle của Chrome đốt CPU trong process renderer (idle ×4 đọc ~80% một nhân). Chỉ số CPU chấm điểm lấy ở desktop ×1; ở ×4 chỉ đọc FPS, interval, long task, main ms/frame.
- JS heap = isolate main của trang (CDP); heap của worker lấy từ memory dump (V8 workers). RSS = `ps` của process renderer + GPU (macOS RSS, tính cả trang dùng chung).
- FPS presented và interval đọc từ Chrome trace (PipelineReporter); trace có chi phí nhỏ trên main thread.
- E2E ghép tap thứ k với row log thứ k của sender (một sender, một tin nhắn, outbox FIFO): wire không mang benchId.
- Event Timing chỉ báo mục ≥ 16 ms; tap không có mục được tính 16 ms (cận trên).
- Skottie WebGL chưa có trong app: cột thứ 5 là lottie-web Canvas2D in Worker (thay Skottie WebGL).
