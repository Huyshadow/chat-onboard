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
