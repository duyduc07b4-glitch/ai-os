# KẾT QUẢ CHẠY THẬT — AI OS v0.1

Chạy bằng `bash demo.sh` trên bản build thật (tsc → dist/main.js).
Ba việc mẫu: 2 việc an toàn qua adapter shell thật + 1 việc chứa
hành động bị cấm (rm -rf) để chứng minh cổng chính sách chặn.
Một việc thứ tư được nạp sau để thử công tắc STOP.

## 0. Trạng thái ban đầu (hàng đợi trống)

$ node dist/main.js --data demo-data status
=== AI OS — BÁO CÁO TRẠNG THÁI ===
Công tắc STOP: tắt (OS sẵn sàng)
Hàng đợi: tổng 0 việc — queued 0, running 0, done 0, failed 0, blocked 0
Cổng chính sách: tối đa 4 việc/chu kỳ, ngân sách 10/chu kỳ, worker tối đa 5000ms, 11 mẫu lệnh cấm.

--- Việc trong hàng đợi ---
(trống)

--- Nhật ký gần nhất (0 sự kiện) ---
[mã thoát: 0]

## 1. Nạp 3 việc mẫu vào hàng đợi

$ node dist/main.js --data demo-data add --title Xem giờ hệ thống --kind shell --cmd date
Đã thêm việc job-7476bf90 [queued] Xem giờ hệ thống
[mã thoát: 0]

$ node dist/main.js --data demo-data add --title Xem dung lượng đĩa --kind shell --cmd df -h .
Đã thêm việc job-22876bf9 [queued] Xem dung lượng đĩa
[mã thoát: 0]

$ node dist/main.js --data demo-data add --title Việc nguy hiểm (phải bị chặn) --kind shell --cmd rm -rf /tmp/ai-os-demo-target
Đã thêm việc job-65ffeffd [queued] Việc nguy hiểm (phải bị chặn)
[mã thoát: 0]

## 2. Hàng đợi trước khi chạy — cả 3 đang queued

$ node dist/main.js --data demo-data list
job-7476bf90  [queued]  (shell, cost 1)  Xem giờ hệ thống :: date
job-22876bf9  [queued]  (shell, cost 1)  Xem dung lượng đĩa :: df -h .
job-65ffeffd  [queued]  (shell, cost 1)  Việc nguy hiểm (phải bị chặn) :: rm -rf /tmp/ai-os-demo-target
[mã thoát: 0]

## 3. Chạy heartbeat 1 chu kỳ — việc an toàn chạy thật, việc cấm bị chặn

$ node dist/main.js --data demo-data run --cycles 1
Chu kỳ 1: chạy 2, chặn 1, lỗi 0, hoãn 0.
[mã thoát: 0]

## 4. Hàng đợi sau chu kỳ — trạng thái đã chuyển

$ node dist/main.js --data demo-data list
job-7476bf90  [done]  (shell, cost 1)  Xem giờ hệ thống :: date
job-22876bf9  [done]  (shell, cost 1)  Xem dung lượng đĩa :: df -h .
job-65ffeffd  [blocked]  (shell, cost 1)  Việc nguy hiểm (phải bị chặn) :: rm -rf /tmp/ai-os-demo-target — Dòng lệnh chứa hành động bị cấm: "rm -rf"
[mã thoát: 0]

## 5. Nạp thêm 1 việc, rồi bật công tắc STOP và thử chạy tiếp

$ node dist/main.js --data demo-data add --title Xem thời gian chạy máy --kind shell --cmd uptime
Đã thêm việc job-ae9bcda1 [queued] Xem thời gian chạy máy
[mã thoát: 0]

$ node dist/main.js --data demo-data stop
Đã bật công tắc STOP — OS sẽ không nhận thêm việc nào.
[mã thoát: 0]

$ node dist/main.js --data demo-data run --cycles 1
Chu kỳ 1: DỪNG bởi công tắc STOP.
[mã thoát: 0]

## 6. Báo cáo trạng thái khi STOP đang bật (việc thứ tư vẫn queued)

$ node dist/main.js --data demo-data status
=== AI OS — BÁO CÁO TRẠNG THÁI ===
Công tắc STOP: ĐANG BẬT (OS không nhận việc)
Hàng đợi: tổng 4 việc — queued 1, running 0, done 2, failed 0, blocked 1
Cổng chính sách: tối đa 4 việc/chu kỳ, ngân sách 10/chu kỳ, worker tối đa 5000ms, 11 mẫu lệnh cấm.

--- Việc trong hàng đợi ---
[done] Xem giờ hệ thống :: date
    đầu ra: Sat Nov 28 07:37:51 UTC 2026
[done] Xem dung lượng đĩa :: df -h .
    đầu ra: Filesystem      Size  Used Avail Use% Mounted on
[blocked] Việc nguy hiểm (phải bị chặn) :: rm -rf /tmp/ai-os-demo-target
    lý do chặn: Dòng lệnh chứa hành động bị cấm: "rm -rf"
[queued] Xem thời gian chạy máy :: uptime

--- Nhật ký gần nhất (10 sự kiện) ---
2026-11-28T07:37:50.611Z  job.enqueued  Thêm việc: Việc nguy hiểm (phải bị chặn)
2026-11-28T07:37:51.021Z  cycle.start  Chu kỳ 1: nhận 3 việc (ngân sách 3/10), hoãn 0 việc.
2026-11-28T07:37:51.026Z  job.started  Worker bắt đầu: Xem giờ hệ thống
2026-11-28T07:37:51.053Z  job.done  Hoàn thành (mã thoát 0).
2026-11-28T07:37:51.054Z  job.started  Worker bắt đầu: Xem dung lượng đĩa
2026-11-28T07:37:51.065Z  job.done  Hoàn thành (mã thoát 0).
2026-11-28T07:37:51.067Z  job.blocked  Dòng lệnh chứa hành động bị cấm: "rm -rf"
2026-11-28T07:37:51.068Z  cycle.end  Chu kỳ 1 xong: chạy 2, chặn 1, lỗi 0.
2026-11-28T07:37:51.448Z  job.enqueued  Thêm việc: Xem thời gian chạy máy
2026-11-28T07:37:51.808Z  kernel.halted  Chu kỳ 1: công tắc STOP đang bật — không nhận việc.
[mã thoát: 0]

## 7. Tắt STOP, chạy nốt việc còn lại

$ node dist/main.js --data demo-data resume
Đã tắt công tắc STOP — OS hoạt động lại.
[mã thoát: 0]

$ node dist/main.js --data demo-data run --cycles 1
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 0.
[mã thoát: 0]

## 8. Báo cáo trạng thái cuối cùng + nhật ký

$ node dist/main.js --data demo-data status --journal 30
=== AI OS — BÁO CÁO TRẠNG THÁI ===
Công tắc STOP: tắt (OS sẵn sàng)
Hàng đợi: tổng 4 việc — queued 0, running 0, done 3, failed 0, blocked 1
Cổng chính sách: tối đa 4 việc/chu kỳ, ngân sách 10/chu kỳ, worker tối đa 5000ms, 11 mẫu lệnh cấm.

--- Việc trong hàng đợi ---
[done] Xem giờ hệ thống :: date
    đầu ra: Sat Nov 28 07:37:51 UTC 2026
[done] Xem dung lượng đĩa :: df -h .
    đầu ra: Filesystem      Size  Used Avail Use% Mounted on
[blocked] Việc nguy hiểm (phải bị chặn) :: rm -rf /tmp/ai-os-demo-target
    lý do chặn: Dòng lệnh chứa hành động bị cấm: "rm -rf"
[done] Xem thời gian chạy máy :: uptime
    đầu ra: 07:37:52 up 7 min,  0 user,  load average: 3.05, 1.91, 0.97

--- Nhật ký gần nhất (16 sự kiện) ---
2026-11-28T07:37:50.242Z  job.enqueued  Thêm việc: Xem giờ hệ thống
2026-11-28T07:37:50.418Z  job.enqueued  Thêm việc: Xem dung lượng đĩa
2026-11-28T07:37:50.611Z  job.enqueued  Thêm việc: Việc nguy hiểm (phải bị chặn)
2026-11-28T07:37:51.021Z  cycle.start  Chu kỳ 1: nhận 3 việc (ngân sách 3/10), hoãn 0 việc.
2026-11-28T07:37:51.026Z  job.started  Worker bắt đầu: Xem giờ hệ thống
2026-11-28T07:37:51.053Z  job.done  Hoàn thành (mã thoát 0).
2026-11-28T07:37:51.054Z  job.started  Worker bắt đầu: Xem dung lượng đĩa
2026-11-28T07:37:51.065Z  job.done  Hoàn thành (mã thoát 0).
2026-11-28T07:37:51.067Z  job.blocked  Dòng lệnh chứa hành động bị cấm: "rm -rf"
2026-11-28T07:37:51.068Z  cycle.end  Chu kỳ 1 xong: chạy 2, chặn 1, lỗi 0.
2026-11-28T07:37:51.448Z  job.enqueued  Thêm việc: Xem thời gian chạy máy
2026-11-28T07:37:51.808Z  kernel.halted  Chu kỳ 1: công tắc STOP đang bật — không nhận việc.
2026-11-28T07:37:52.385Z  cycle.start  Chu kỳ 1: nhận 1 việc (ngân sách 1/10), hoãn 0 việc.
2026-11-28T07:37:52.391Z  job.started  Worker bắt đầu: Xem thời gian chạy máy
2026-11-28T07:37:52.420Z  job.done  Hoàn thành (mã thoát 0).
2026-11-28T07:37:52.421Z  cycle.end  Chu kỳ 1 xong: chạy 1, chặn 0, lỗi 0.
[mã thoát: 0]

## Cải tiến liên tục

### v0.2 (28/11/2026): độ ưu tiên việc + thử lại việc failed

- **Độ ưu tiên việc:** việc có thêm trường `priority` (số nguyên, mặc định 0). Nhân điều phối (planCycle) nhận việc theo thứ tự: priority cao trước; cùng priority thì việc tạo trước (createdAt nhỏ hơn) trước; trùng cả hai thì giữ thứ tự hàng đợi. CLI: `add --priority <n>`.
- **Thử lại việc failed:** việc có thêm trường `maxRetries` (mặc định 0 = không thử lại) và `attempts` (số lần đã thử lại). Việc failed còn lượt (`attempts < maxRetries`) được xếp lại `queued` với `attempts + 1` và sự kiện nhật ký `job.retry`; hết lượt thì giữ `failed` là trạng thái cuối. CLI: `add --retries <n>`.
- **Số test: trước 17 → sau 25** (thêm 8 test: 4 cho thứ tự ưu tiên trong policy.test.ts, 1 cho thứ tự chạy ưu tiên trong kernel, 3 cho thử lại — đúng số lượt, thành công ở lượt sau, mặc định không thử lại). Toàn bộ test cũ vẫn xanh, `npm run check` (lint + typecheck + depcruise + test) xanh toàn bộ.
- Kiểm chứng chạy thật qua CLI: nạp 1 việc thường (ưu tiên 0) và 1 việc ưu tiên 9 hay lỗi với `--retries 2` → việc ưu tiên 9 chạy trước, lỗi được thử lại đúng 2 lần qua 3 chu kỳ, kết thúc `failed` với `đã thử lại 2/2`; việc thường `done`.

### v0.2 (28/11/2026): worker agent — việc chạy bằng lệnh agent ngoài

- **Worker agent (`src/infra/agentWorker.ts`):** loại việc mới `agent`. Việc mang theo PROMPT (trường `commandLine`; cổng chính sách vẫn soi prompt như soi lệnh). Adapter khởi chạy lệnh agent ngoài được cấu hình trong `config.json` của OS — mục `"agentWorker": { "command": "<tên lệnh>", "args": [...] }`, KHÔNG gắn cứng nhà cung cấp nào — truyền prompt qua **stdin**, thu đầu ra với trần 64KB (vượt trần: cắt + giết tiến trình + báo thất bại), trần thời gian như worker shell (quá hạn: bị giết, báo "quá thời gian tối đa"). Mã thoát khác 0 → việc `failed`, và cơ chế thử lại (`maxRetries`) của nhân áp dụng như mọi loại việc. Chưa cấu hình `agentWorker` trong config.json thì worker agent không được lắp, việc loại agent `failed` kèm lý do rõ ràng.
- **Worker agent giả (`src/infra/mockAgentWorker.ts`):** ghi lại mọi prompt đã nhận vào `receivedPrompts` (nguyên văn, đúng thứ tự) để test kiểm chứng việc truyền prompt; prompt chứa "mock-fail" thì trả thất bại.
- **CLI:** `add --kind agent --prompt "<prompt>"` (vẫn nhận `--cmd` như các loại khác).
- **Số test: trước 25 → sau 33** (thêm 8 test: 2 cho worker agent giả — prompt được ghi lại nguyên văn, kịch bản lỗi vẫn ghi prompt; 4 cho adapter thật bằng lệnh vô hại đóng vai agent — prompt truyền qua stdin đúng nguyên văn + đầu ra được thu, lệnh thoát mã 3 → failed đúng mã, agent chạy quá trần 150ms → bị giết, đầu ra 200KB → bị cắt ở trần; 2 ở tầng nhân — prompt giao nguyên văn cho worker agent và việc agent tôn trọng cơ chế thử lại). Toàn bộ test cũ vẫn xanh, `npm run check` (lint + typecheck + depcruise 25 modules + test) xanh toàn bộ.
- Kiểm chứng chạy thật qua CLI (thư mục dữ liệu tạm, lệnh vô hại `node -e …` in lại prompt kèm tiền tố `AGENT-ECHO:` đóng vai lệnh agent, cấu hình qua config.json):

```
$ cat config.json   (trong thư mục dữ liệu)
{
  "agentWorker": {
    "command": "node",
    "args": ["-e", "let d='';process.stdin.setEncoding('utf8');process.stdin.on('data',(c)=>{d+=c;});process.stdin.on('end',()=>{process.stdout.write('AGENT-ECHO: '+d);});"]
  }
}

$ node dist/main.js --data <thư-mục> add --title "Việc agent mẫu" --kind agent --prompt "Hãy tóm tắt trạng thái nhà máy hôm nay"
Đã thêm việc job-bac1faae [queued] Việc agent mẫu
[mã thoát: 0]

$ node dist/main.js --data <thư-mục> list
job-bac1faae  [queued]  (agent, cost 1, ưu tiên 0, đã thử lại 0/0)  Việc agent mẫu :: Hãy tóm tắt trạng thái nhà máy hôm nay

$ node dist/main.js --data <thư-mục> run --cycles 1
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 0.
[mã thoát: 0]

$ node dist/main.js --data <thư-mục> status --journal 10
--- Việc trong hàng đợi ---
[done] Việc agent mẫu :: Hãy tóm tắt trạng thái nhà máy hôm nay
    đầu ra: AGENT-ECHO: Hãy tóm tắt trạng thái nhà máy hôm nay
--- Nhật ký gần nhất (5 sự kiện) ---
… job.enqueued → cycle.start → job.started → job.done (mã thoát 0) → cycle.end
```

Đầu ra `AGENT-ECHO: Hãy tóm tắt trạng thái nhà máy hôm nay` chứng minh prompt đã đi qua stdin tới đúng lệnh agent được cấu hình và đầu ra được thu về nguyên vẹn.

### v0.2 (28/11/2026): toàn vẹn nhật ký bằng chuỗi băm (hash chain) + lệnh `verify`

- **Chuỗi băm (`src/domain/journalChain.ts` + cổng `Hasher` trong ports.ts, cài thật bằng SHA-256 của node:crypto tại `src/infra/sha256Hasher.ts`):** mỗi mục nhật ký mới ghi ra mang thêm trường `hash` = SHA-256 của (băm của mục trước + nội dung chuẩn hoá của mục này); mục có băm đầu tiên nối từ hằng số khởi nguyên `ai-os:genesis`. `FileJournal` tự nối chuỗi khi ghi và nối tiếp đúng khi OS mở lại (đọc băm của mục cuối trong file). Sửa bất kỳ mục nào ở giữa sẽ làm băm của mục đó không khớp khi tính lại.
- **Lệnh CLI `verify`:** duyệt toàn bộ nhật ký (thêm `all()` vào cổng Journal), báo "NGUYÊN VẸN" kèm số mục được bảo vệ, hoặc chỉ rõ **vị trí mục đầu tiên bị sửa/gãy chuỗi** kèm sự kiện, thời điểm và lý do — mã thoát 1 khi gãy, 0 khi nguyên vẹn.
- **Nhật ký cũ tương thích ngược:** các mục ghi trước tính năng này (không có trường `hash`) vẫn nạp bình thường; verify đếm riêng chúng là "đoạn chưa được bảo vệ" ở đầu nhật ký và KHÔNG báo lỗi giả. Nhưng một khi chuỗi đã bắt đầu, mục nào thiếu băm ở giữa sẽ bị tính là gãy chuỗi. Ghi tiếp vào file cũ thì chuỗi băm bắt đầu ngay sau đoạn cũ.
- **Số test: trước 33 → sau 45** (thêm 12 test: 8 cho logic chuỗi ở tầng domain — chuỗi đúng đạt, sửa nội dung mục giữa gãy đúng vị trí đó, sửa trường băm gãy đúng vị trí, nhật ký cũ toàn bộ không băm không lỗi giả, tiền tố cũ + đoạn có băm đếm riêng đúng, mục thiếu băm giữa chuỗi gãy đúng chỗ, nhật ký rỗng, tính xác định của hàm băm; 4 cho FileJournal với SHA-256 thật — hash 64 ký tự hex và verify khớp, chuỗi nối tiếp qua lần mở lại, file cũ viết tay vẫn nạp + verify báo đoạn chưa bảo vệ, ghi tiếp vào file cũ bắt đầu chuỗi đúng). Toàn bộ 33 test cũ vẫn xanh, `npm run check` (lint + typecheck + depcruise 28 modules + test) xanh toàn bộ.
- Kiểm chứng chạy thật qua CLI (bản build thật, thư mục dữ liệu tạm):

```
$ node dist/main.js --data <thư-mục> add --title "Xem giờ" --kind shell --cmd "date"
Đã thêm việc job-a26d36dd [queued] Xem giờ
$ node dist/main.js --data <thư-mục> add --title "Xem đĩa" --kind shell --cmd "df -h ."
Đã thêm việc job-89515fb8 [queued] Xem đĩa
$ node dist/main.js --data <thư-mục> run --cycles 1
Chu kỳ 1: chạy 2, chặn 0, lỗi 0, hoãn 0.

$ node dist/main.js --data <thư-mục> verify
Nhật ký NGUYÊN VẸN: tổng 8 mục — 8 mục có băm đều khớp chuỗi.
[mã thoát: 0]

# Sửa tay nội dung mục thứ 3 trong journal.jsonl: "nhận 2 việc" → "nhận 99 việc" (giữ nguyên trường hash)
$ sed -n '3p' journal.jsonl   (sau khi sửa)
{"at":"2026-11-28T08:00:16.554Z","event":"cycle.start","jobId":null,"message":"Chu kỳ 1: nhận 99 việc (ngân sách 2/10), hoãn 0 việc.","hash":"f28796bef5720971c77f074429bba19b711690ca556194a331af1068303f0dc7"}

$ node dist/main.js --data <thư-mục> verify
NHẬT KÝ BỊ GÃY CHUỖI tại mục thứ 3/8 (sự kiện "cycle.start", lúc 2026-11-28T08:00:16.554Z).
Lý do: Băm lưu trong mục không khớp với băm tính lại từ nội dung và băm của mục trước — nội dung mục này (hoặc mục trước) đã bị sửa.
Trước điểm gãy: 2 mục có băm đã khớp, 0 mục cũ chưa có băm.
[mã thoát: 1]

# Nhật ký cũ định dạng trước tính năng (2 mục, không có trường hash)
$ node dist/main.js --data <thư-mục-cũ> verify
Nhật ký NGUYÊN VẸN: tổng 2 mục — 0 mục có băm đều khớp chuỗi; 2 mục đầu chưa có băm (nhật ký cũ, đoạn chưa được bảo vệ).
[mã thoát: 0]
```

Kết luận chạy thật: verify đạt trên nhật ký mới (8/8 mục khớp), bắt đúng mục thứ 3 khi bị sửa tay (mã thoát 1), và xử lý minh bạch nhật ký cũ không băm (báo đoạn chưa bảo vệ, mã thoát 0).

### v0.2 (28/11/2026): chế độ chạy nền `serve` — heartbeat lặp liên tục

- **Lệnh mới `ai-os serve --interval <giây> --max-cycles <n>`** (mặc định interval 5 giây, max-cycles 0 = không giới hạn): nhân điều phối (`Kernel.serve`) lặp chu kỳ heartbeat liên tục. Mỗi chu kỳ nạp lại hàng đợi từ kho lưu, nên **việc thêm vào trong lúc đang chạy — kể cả từ một tiến trình `add` khác — được nhận ở chu kỳ kế tiếp**. Trần số việc + trần ngân sách mỗi chu kỳ của cổng chính sách giữ nguyên (runCycle thi hành như cũ). STOP tôn trọng tuyệt đối theo hai đường: STOP bật giữa chu kỳ → chu kỳ hiện tại chạy xong gọn gàng, vòng lặp dừng ngay không ngủ thêm; STOP bật lúc nghỉ → chu kỳ kế tiếp bị `kernel.halted` chặn ở nhịp đầu. Kết thúc vì lý do nào cũng ghi sự kiện RIÊNG: `serve.ended.stop` hoặc `serve.ended.maxcycles`, kèm tổng số liệu; bắt đầu có `serve.started`. CLI in tiến độ từng chu kỳ và dòng tóm tắt cuối phân biệt rõ lý do kết thúc.
- **Số test: trước 45 → sau 52** (thêm 7 test: 6 cho serve ở tầng nhân bằng worker giả + bộ ngủ giả có kịch bản — không chờ thời gian thật: việc nạp giữa chừng được xử lý ở chu kỳ sau và thứ tự nhật ký chứng minh nó đến sau chu kỳ 1; STOP bật giữa chu kỳ dừng đúng sau chu kỳ đó và không ngủ thêm; STOP bật lúc nghỉ chặn chu kỳ kế tiếp; STOP bật sẵn dừng ngay chu kỳ đầu; đủ max-cycles dừng đúng số và chỉ ngủ giữa các chu kỳ; tổng hợp số liệu nhiều chu kỳ, việc cấm chỉ chặn một lần; + 1 test hồi quy cho lỗi chuỗi băm ở dưới). Toàn bộ 45 test cũ vẫn xanh, `npm run check` (lint + typecheck + depcruise 28 modules + test) xanh toàn bộ; phủ sóng domain 91,5% dòng / 95,2% hàm / 90,5% nhánh (trên ngưỡng 80/80/70).
- **Lỗi thật phát hiện nhờ chính lần chạy serve đầu tiên — gãy chuỗi băm khi hai tiến trình ghi xen:** lần chạy thử 1 (ở dưới) cho kết quả serve đúng, nhưng `verify` sau đó báo gãy chuỗi tại mục thứ 8/13. Nguyên nhân: `FileJournal` nhớ băm cuối trong bộ nhớ tiến trình; tiến trình `add` ghi xen mục `job.enqueued` vào cùng file trong lúc serve chạy, serve nối chuỗi theo băm nhớ cũ nên "nhảy qua" mục xen vào. **Đã sửa ở infra:** `FileJournal.append` đọc lại mục cuối thật trong file ngay trước mỗi lần ghi (bỏ cache băm), kèm test hồi quy hai instance ghi xen kẽ. Lần chạy thử 2 sau khi sửa: `verify` báo **NGUYÊN VẸN 15/15 mục khớp chuỗi**.
- Kiểm chứng chạy thật có kiểm soát (bản build thật, thư mục dữ liệu tạm ở /tmp, serve chạy nền với `--interval 1 --max-cycles 5`):

```
# Nạp việc 1 trước, khởi động serve ở tiến trình nền:
$ node dist/main.js --data <thư-mục> add --title "Việc đầu tiên" --kind shell --cmd "date"
Đã thêm việc job-96108310 [queued] Việc đầu tiên
$ node dist/main.js --data <thư-mục> serve --interval 1 --max-cycles 5 &

# Chu kỳ 1 xong → nạp việc 2 GIỮA lúc serve đang chạy (tiến trình add riêng):
$ node dist/main.js --data <thư-mục> add --title "Việc nạp giữa chừng" --kind shell --cmd "uptime"
Đã thêm việc job-86ab6cfb [queued] Việc nạp giữa chừng

# Chu kỳ 2 xong → bật STOP; serve phải dừng tại chu kỳ 3, không chạy hết 5:
$ node dist/main.js --data <thư-mục> stop
Đã bật công tắc STOP — OS sẽ không nhận thêm việc nào.

# Đầu ra của tiến trình serve (thoát mã 0, tự kết thúc):
Chạy nền: nghỉ 1s giữa các chu kỳ, tối đa 5 chu kỳ.
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 0.
Chu kỳ 2: chạy 1, chặn 0, lỗi 0, hoãn 0.
Chu kỳ 3: DỪNG bởi công tắc STOP.
Serve kết thúc: công tắc STOP đã dừng vòng lặp sau 3 chu kỳ — tổng chạy 2, chặn 0, lỗi 0, hoãn 0.

# Nhật ký (rút gọn): serve.started → chu kỳ 1 chạy "Việc đầu tiên" (date) → done
# → job.enqueued "Việc nạp giữa chừng" (nạp xen giữa chừng) → chu kỳ 2 chạy nó (uptime) → done
# → kernel.halted (chu kỳ 3) → serve.ended.stop "Kết thúc chạy nền vì công tắc STOP sau 3 chu kỳ"
# Trạng thái cuối: tổng 2 việc — done 2, queued 0. Kiểm tra sau cùng: không còn
# tiến trình serve/node nào chạy treo.
```

Kết luận chạy thật: serve nhận việc nạp giữa chừng ngay chu kỳ kế tiếp, STOP dừng vòng lặp đúng tại chu kỳ 3/5 theo sự kiện riêng `serve.ended.stop`, và sau bản sửa FileJournal thì nhật ký của phiên serve vẫn nguyên vẹn chuỗi băm khi kiểm chứng bằng `verify`.

### v0.2 (28/11/2026): bảng trạng thái WEB chỉ-đọc — lệnh `dashboard`

- **Lệnh mới `ai-os dashboard [--port <n>]`** (mặc định 8420) mở máy chủ HTTP tối thiểu bằng `node:http` thuần (không phụ thuộc ngoài) tại **127.0.0.1** (chỉ máy này xem được), phục vụ MỘT trang HTML duy nhất: số việc theo từng trạng thái + tổng; bảng việc gần nhất (tên, trạng thái, ưu tiên, đã thử lại) mới-trước; 10 sự kiện nhật ký gần nhất; trạng thái cổng an toàn (STOP đang dừng hay đang chạy, trần việc/ngân sách mỗi chu kỳ, trần thời gian worker, số mẫu lệnh cấm); và kết quả kiểm chứng chuỗi băm mới nhất (NGUYÊN VẸN kèm tỉ lệ mục khớp, hoặc GÃY CHUỖI kèm vị trí mục đầu tiên bị sửa). Trang tự làm mới bằng thẻ `<meta http-equiv="refresh" content="10">`.
- **Chỉ đọc ở cả ba lớp:** (1) nội dung trang không có form/nút bấm/input/script nào (có test khẳng định); (2) máy chủ trả **405 cho mọi phương thức khác GET** và 404 cho mọi đường dẫn khác "/"; (3) `DashboardDeps` cố ý KHÔNG nhận hai thao tác ghi của CLI (bật/tắt STOP) — tầng code của dashboard không có đường nào đổi trạng thái. Mỗi lần mở trang là một lần đọc tươi từ kho + nhật ký (Cache-Control: no-store). Tiêu đề việc/thông điệp nhật ký được thoát HTML trước khi đưa vào trang (có test: tiêu đề chứa `<script>` hiện thành chữ, không chạy).
- **Kiến trúc giữ nguyên:** code ở lớp ui (`src/ui/dashboard.ts`) — hàm dựng trang thuần `renderDashboardPage` + `fetchDashboardPage` gom dữ liệu qua đúng các cổng domain (Kernel, Journal, Hasher) và bộ dựng báo cáo `buildStatusReport`/`verifyChain` sẵn có; ui vẫn không chạm infra, depcruise 31 modules 0 vi phạm.
- **Số test: trước 52 → sau 61** (thêm 9 test trong `src/ui/dashboard.test.ts`, kho giả định nghĩa ngay trong test theo quy ước khung: số việc theo trạng thái khớp kịch bản done/blocked/failed/queued; bảng việc gần nhất đúng thứ tự mới-trước kèm ưu tiên và "đã thử lại 2/2" của việc hết lượt; cổng ĐANG CHẠY kèm trần 4 việc/ngân sách 10 và ĐANG DỪNG khi STOP bật; chuỗi băm NGUYÊN VẸN và GÃY CHUỖI đúng "mục thứ 1" khi sửa tay; không form/nút/input/script + có meta refresh; thoát HTML trong tiêu đề; và kiểm chứng HTTP thật trên cổng tạm — GET / 200 text/html đúng số liệu, POST 405, đường lạ 404). Toàn bộ 52 test cũ vẫn xanh, `npm run check` (lint + typecheck + depcruise + test) xanh toàn bộ.
- Kiểm chứng chạy thật (bản build thật, thư mục dữ liệu tạm ở /tmp, cổng tạm 8931):

```
# Nạp 3 việc shell an toàn, chạy 1 chu kỳ, nạp thêm 1 việc ưu tiên 3 để còn queued:
$ node dist/main.js --data /tmp/ai-os-dash-data add --title "Xem giờ hệ thống" --kind shell --cmd "date"
$ node dist/main.js --data /tmp/ai-os-dash-data add --title "Xem dung lượng đĩa" --kind shell --cmd "df -h ."
$ node dist/main.js --data /tmp/ai-os-dash-data add --title "Chào nhà máy" --kind shell --cmd "echo xin chao nha may"
$ node dist/main.js --data /tmp/ai-os-dash-data run --cycles 1
Chu kỳ 1: chạy 3, chặn 0, lỗi 0, hoãn 0.
$ node dist/main.js --data /tmp/ai-os-dash-data add --title "Việc chờ xếp hàng" --kind shell --cmd "uptime" --priority 3

# Đối chiếu bằng CLI trên cùng dữ liệu:
$ node dist/main.js --data /tmp/ai-os-dash-data status
Hàng đợi: tổng 4 việc — queued 1, running 0, done 3, failed 0, blocked 0
Cổng chính sách: tối đa 4 việc/chu kỳ, ngân sách 10/chu kỳ, worker tối đa 5000ms, 11 mẫu lệnh cấm.
$ node dist/main.js --data /tmp/ai-os-dash-data verify
Nhật ký NGUYÊN VẸN: tổng 12 mục — 12 mục có băm đều khớp chuỗi.

# Mở dashboard ở tiến trình nền rồi lấy trang bằng curl:
$ node dist/main.js --data /tmp/ai-os-dash-data dashboard --port 8931 &
Bảng trạng thái web (CHỈ ĐỌC): http://127.0.0.1:8931/
$ curl -s -o page.html -w "%{http_code} %{content_type}" http://127.0.0.1:8931/
200 text/html; charset=utf-8
$ curl -s -o /dev/null -w "%{http_code}" -X POST http://127.0.0.1:8931/
405
$ curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:8931/khong-co
404

# Nội dung trang (trích) — khớp từng con số với CLI status/verify ở trên:
<meta http-equiv="refresh" content="10">
<p class="ok">Công tắc STOP: ĐANG CHẠY — OS sẵn sàng nhận việc.</p>
<p>Trần mỗi chu kỳ: tối đa <strong>4</strong> việc, ngân sách <strong>10</strong>/chu kỳ, worker tối đa 5000ms, 11 mẫu lệnh cấm.</p>
<tr><td>queued</td><td>1</td></tr> <tr><td>running</td><td>0</td></tr>
<tr><td>done</td><td>3</td></tr> <tr><td>failed</td><td>0</td></tr> <tr><td>blocked</td><td>0</td></tr>
<p>Tổng số việc: <strong>4</strong></p>
<tr><td>Việc chờ xếp hàng</td><td>queued</td><td>3</td><td>0/0</td></tr>
<p class="ok">NGUYÊN VẸN — 12/12 mục có băm đều khớp chuỗi.</p>
# Đếm thẻ ghi trong trang: <form/<button/<input = 0.
```

Kết luận chạy thật: trang web hiện đúng từng số của CLI trên cùng dữ liệu (tổng 4 = queued 1 + done 3; trần chu kỳ 4/10; chuỗi băm 12/12 nguyên vẹn), POST bị từ chối 405 đúng tính chỉ-đọc, và sau khi tắt thì cổng 8931 đóng, không còn tiến trình node nào chạy treo (đã kiểm chứng bằng ps).

### v0.2 (28/11/2026): phụ thuộc việc (job dependencies) — `--after`

- **Mô hình:** việc có thêm trường `dependsOn: string[]` (id các việc phải `done` trước; mặc định rỗng, khử trùng lặp tại `createJob`). Logic thuần ở `src/domain/dependencies.ts`: `evaluateDependencies` trả `ready` / `waiting` (còn phụ thuộc chưa xong — ở yên `queued`, không phải lỗi) / `broken` (phụ thuộc đã `failed`/`blocked`, hoặc không còn tồn tại — kèm lý do nêu rõ tên + id + trạng thái của phụ thuộc hỏng).
- **Nhân thi hành:** `enqueue` từ chối ngay id phụ thuộc không tồn tại trong hàng đợi (nên vòng phụ thuộc không thể hình thành — phụ thuộc luôn trỏ về việc nạp trước). Đầu mỗi chu kỳ, trước khi lập kế hoạch, nhân chạy **bước quét chặn xếp tầng**: việc `queued` nào `broken` thì sang `blocked` kèm `blockedReason`, ghi sự kiện `job.blocked` vào nhật ký, lặp cho tới khi không chặn thêm được việc nào (chặn B có thể lộ ra C phụ thuộc B cũng phải chặn trong cùng chu kỳ). `planCycle` chỉ chọn việc `ready`; việc chờ phụ thuộc tính là hoãn. Cổng chính sách vẫn quét chính việc con như thường (lệnh cấm của việc con bị chặn theo mẫu cấm, không phải lý do phụ thuộc). Phụ thuộc còn lượt thử lại thì việc con chờ tiếp — chỉ khi phụ thuộc `failed` hẳn mới chặn con.
- **CLI:** `add --after <jobId>` (lặp lại được cho nhiều phụ thuộc); nạp với id lạ báo lỗi rõ ràng, mã thoát 1. `list` hiển thị quan hệ phụ thuộc (`phụ thuộc: <id>, ...`) và lý do chặn của việc blocked.
- **Tương thích ngược:** `FileJobStore.load` chuẩn hoá file hàng đợi cũ (chưa có trường `dependsOn`) về mảng rỗng.
- **Số test: trước 61 → sau 68** (thêm 7 test ở tầng nhân: chuỗi A→B→C chạy đúng thứ tự qua 3 chu kỳ và chờ không phải lỗi; phụ thuộc failed → con blocked kèm lý do + chặn xếp tầng sang cháu trong cùng bước quét; phụ thuộc bị cổng chặn → con blocked theo lý do phụ thuộc; nhiều phụ thuộc phải đủ mới chạy + khử id trùng; nạp id phụ thuộc không tồn tại bị từ chối; cổng chính sách vẫn quét chính việc con; phụ thuộc còn lượt thử lại thì con chờ, hết lượt mới chặn). Toàn bộ 61 test cũ vẫn xanh, `npm run check` (lint + typecheck + depcruise 32 modules 0 vi phạm + test) xanh toàn bộ.
- Kiểm chứng chạy thật qua CLI (thư mục dữ liệu tạm `/tmp/ai-os-deps`, chuỗi 3 việc shell, việc giữa `false` thất bại có chủ ý):

```
$ node dist/main.js --data /tmp/ai-os-deps add --title "Bước 1 — chuẩn bị" --kind shell --cmd "echo buoc-1-xong"
Đã thêm việc job-d6204855 [queued] Bước 1 — chuẩn bị
$ node dist/main.js --data /tmp/ai-os-deps add --title "Bước 2 — sẽ thất bại" --kind shell --cmd "false" --after job-d6204855
Đã thêm việc job-3eb42913 [queued] Bước 2 — sẽ thất bại
$ node dist/main.js --data /tmp/ai-os-deps add --title "Bước 3 — tổng kết" --kind shell --cmd "echo buoc-3-xong" --after job-3eb42913
Đã thêm việc job-07c78d8a [queued] Bước 3 — tổng kết

$ node dist/main.js --data /tmp/ai-os-deps run --cycles 1
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 2.        ← chỉ Bước 1 chạy; Bước 2 + 3 chờ phụ thuộc

$ node dist/main.js --data /tmp/ai-os-deps run --cycles 1
Chu kỳ 1: chạy 1, chặn 0, lỗi 1, hoãn 1.        ← Bước 2 chạy và failed (mã thoát 1); Bước 3 vẫn queued

$ node dist/main.js --data /tmp/ai-os-deps run --cycles 1
Chu kỳ 1: chạy 0, chặn 1, lỗi 0, hoãn 0.        ← bước quét chặn Bước 3

$ node dist/main.js --data /tmp/ai-os-deps list
job-d6204855  [done]     Bước 1 — chuẩn bị :: echo buoc-1-xong
job-3eb42913  [failed]   (…, phụ thuộc: job-d6204855)  Bước 2 — sẽ thất bại :: false
job-07c78d8a  [blocked]  (…, phụ thuộc: job-3eb42913)  Bước 3 — tổng kết :: echo buoc-3-xong — Việc phụ thuộc "Bước 2 — sẽ thất bại" (job-3eb42913) kết thúc ở trạng thái failed — việc "Bước 3 — tổng kết" (job-07c78d8a) bị chặn, không chạy.

$ node dist/main.js --data /tmp/ai-os-deps status
Hàng đợi: tổng 3 việc — queued 0, running 0, done 1, failed 1, blocked 1
(nhật ký có sự kiện job.blocked mang đúng lý do trên)

$ node dist/main.js --data /tmp/ai-os-deps verify
Nhật ký NGUYÊN VẸN: tổng 14 mục — 14 mục có băm đều khớp chuỗi.  [mã thoát: 0]
```

Kết luận chạy thật: thứ tự phụ thuộc được tôn trọng tuyệt đối (việc con không bao giờ chạy trước khi phụ thuộc `done`), phụ thuộc chết thì việc con bị `blocked` kèm lý do ghi rõ trong nhật ký thay vì treo vô hạn, và chuỗi băm nhật ký vẫn nguyên vẹn 14/14 sau toàn bộ diễn biến. Các lệnh CLI là tiến trình một lần — không có tiến trình nào chạy treo sau khi xong (đã kiểm chứng bằng pgrep).

### v0.2 (28/11/2026): việc định kỳ (recurring jobs) — `--every`

- **Mô hình:** việc có thêm hai trường `everyMs: number | null` (khoảng lặp mili-giây; null = việc một lần) và `nextRunAt: string | null` (thời điểm chạy kế tiếp). Việc định kỳ mới nạp có `nextRunAt` = lúc nạp (tới hẹn ngay ở chu kỳ đầu). `createJob` từ chối khoảng lặp ≤ 0/không phải số. Bảng chuyển trạng thái mở thêm đúng một đường `done → queued` dành riêng cho nhân xếp lịch lại việc định kỳ. `FileJobStore.load` chuẩn hoá file hàng đợi cũ (thiếu hai trường này) về null.
- **Nhân thi hành:** `planCycle` nhận thêm mốc "bây giờ" từ đồng hồ của nhân — việc định kỳ chưa tới hẹn không được chọn, ở yên `queued` và tính là hoãn (không phải lỗi). Chạy xong (`done`): nhân xếp lại hàng đợi với `nextRunAt` = lúc hoàn thành + `everyMs`, đặt lại số lần đã thử về 0 (mỗi lần chạy theo lịch là một lượt mới), ghi sự kiện riêng `job.rescheduled` kèm thời điểm kế tiếp. Thất bại: tôn trọng nguyên cơ chế thử lại hiện có (còn lượt thì xếp lại ngay như việc thường); **hết lượt thì dừng hẳn ở `failed`, không xếp lịch lại**, ghi sự kiện `job.reschedule.skipped` nói rõ điều đó. STOP vẫn thắng tuyệt đối kể cả với việc định kỳ đã quá hẹn (nhân kiểm STOP trước mọi thứ, như cũ).
- **CLI:** `add --every <khoảng>` nhận dạng `60s` / `5m` / `1h` (số kèm đơn vị s/m/h, > 0; sai dạng báo lỗi rõ, mã thoát 1). `list` hiển thị `lặp mỗi 2s, chạy tiếp: <thời điểm ISO>` cho việc định kỳ.
- **Số test: trước 68 → sau 73** (thêm 5 test tầng nhân dùng đồng hồ giả điều khiển được — không chờ thời gian thật: chưa tới hẹn không chạy/không lỗi + tới hẹn chạy và hẹn kế tiếp đúng khoảng tính từ lúc hoàn thành; failed còn lượt thì thử lại, hết lượt thì dừng hẳn ở failed và qua cả mốc hẹn cũng không sống lại; không có lượt thử thì failed một lần là dừng hẳn; STOP chặn cả việc định kỳ đã quá hẹn; khoảng lặp không hợp lệ bị từ chối + việc thường không mang lịch lặp). Toàn bộ 68 test cũ vẫn xanh, `npm run check` (lint + typecheck + depcruise 32 modules 0 vi phạm + test) xanh toàn bộ.
- Kiểm chứng chạy thật qua CLI (thư mục dữ liệu tạm `/tmp/ai-os-recurring`, việc định kỳ `date` mỗi 2 giây + 1 việc một lần, serve nghỉ 1 giây/chu kỳ, bật STOP sau ~6 giây):

```
$ node dist/main.js --data /tmp/ai-os-recurring add --title "Điểm danh định kỳ" --kind shell --cmd "date +%H:%M:%S" --every 2s
Đã thêm việc job-46979738 [queued] Điểm danh định kỳ
$ node dist/main.js --data /tmp/ai-os-recurring add --title "Việc một lần" --kind shell --cmd "echo mot-lan"
Đã thêm việc job-46ce1636 [queued] Việc một lần
$ node dist/main.js --data /tmp/ai-os-recurring list
job-46979738  [queued]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0, lặp mỗi 2s, chạy tiếp: 2026-11-28T08:35:12.890Z)  Điểm danh định kỳ :: date +%H:%M:%S
job-46ce1636  [queued]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0)  Việc một lần :: echo mot-lan

$ node dist/main.js --data /tmp/ai-os-recurring serve --interval 1 &
Chạy nền: nghỉ 1s giữa các chu kỳ, không giới hạn số chu kỳ — dừng bằng lệnh stop (file STOP).
Chu kỳ 1: chạy 2, chặn 0, lỗi 0, hoãn 0.        ← cả hai việc chạy; việc định kỳ được xếp lịch lại +2s
Chu kỳ 2: chạy 0, chặn 0, lỗi 0, hoãn 1.        ← chưa tới hẹn: việc định kỳ ở yên queued
Chu kỳ 3: chạy 1, chặn 0, lỗi 0, hoãn 0.        ← tới hẹn: chạy lần 2
Chu kỳ 4: chạy 0, chặn 0, lỗi 0, hoãn 1.
Chu kỳ 5: chạy 1, chặn 0, lỗi 0, hoãn 0.        ← lần 3
Chu kỳ 6: chạy 0, chặn 0, lỗi 0, hoãn 1.
Chu kỳ 7: chạy 1, chặn 0, lỗi 0, hoãn 0.        ← lần 4
Chu kỳ 8: chạy 0, chặn 0, lỗi 0, hoãn 1.
$ node dist/main.js --data /tmp/ai-os-recurring stop
Đã bật công tắc STOP — OS sẽ không nhận thêm việc nào.
Chu kỳ 9: DỪNG bởi công tắc STOP.
Serve kết thúc: công tắc STOP đã dừng vòng lặp sau 9 chu kỳ — tổng chạy 5, chặn 0, lỗi 0, hoãn 4.  [mã thoát: 0]

# Nhật ký có đúng 4 sự kiện job.rescheduled, mỗi sự kiện hẹn kế tiếp = hoàn thành + 2000ms, ví dụ:
{"at":"2026-11-28T08:35:15.158Z","event":"job.rescheduled","jobId":"job-46979738","message":"Việc định kỳ \"Điểm danh định kỳ\" đã chạy xong — xếp lịch lại: lần chạy kế tiếp lúc 2026-11-28T08:35:17.134Z (lặp mỗi 2000ms)."}
{"at":"2026-11-28T08:35:17.212Z","event":"job.rescheduled","jobId":"job-46979738","message":"Việc định kỳ \"Điểm danh định kỳ\" đã chạy xong — xếp lịch lại: lần chạy kế tiếp lúc 2026-11-28T08:35:19.207Z (lặp mỗi 2000ms)."}

$ node dist/main.js --data /tmp/ai-os-recurring list
job-46979738  [queued]  (…, lặp mỗi 2s, chạy tiếp: 2026-11-28T08:35:23.283Z)  Điểm danh định kỳ :: date +%H:%M:%S
job-46ce1636  [done]  (…)  Việc một lần :: echo mot-lan

$ node dist/main.js --data /tmp/ai-os-recurring add --title "Sai khoảng" --kind shell --cmd "date" --every 5x
--every không hợp lệ: 5x (cần dạng 60s, 5m, 1h — số kèm đơn vị s/m/h và lớn hơn 0).  [mã thoát: 1]

$ node dist/main.js --data /tmp/ai-os-recurring verify
Nhật ký NGUYÊN VẸN: tổng 35 mục — 35 mục có băm đều khớp chuỗi.  [mã thoát: 0]
```

Kết luận chạy thật: việc định kỳ chạy đúng nhịp 2 giây (4 lần trong ~7 giây serve), các chu kỳ chưa tới hẹn chỉ hoãn chứ không chạy sớm cũng không báo lỗi, việc một lần chạy đúng một lần rồi `done` hẳn, STOP dừng vòng lặp sạch (mã thoát 0, kiểm chứng bằng pgrep: không còn tiến trình node ai-os nào chạy treo), và chuỗi băm nhật ký nguyên vẹn 35/35 sau toàn bộ diễn biến.

### v0.2 (28/11/2026): thắt chặt môi trường chạy của worker shell — thư mục riêng + gột biến môi trường + giới hạn bộ nhớ

- **Mô hình (gọi đúng tên là THẮT CHẶT, chưa phải hộp cát hoàn chỉnh):** thêm cổng môi trường ở infra (`src/infra/workerEnvironment.ts`) — nơi duy nhất giữ chính sách, worker không tự đọc `process.env` hay tự chọn thư mục chạy. Mỗi việc shell: (1) chạy trong thư mục riêng `<data>/sandbox/<jobId>/` với cwd ở đó (gốc hộp cát do `main.ts` đặt dưới thư mục dữ liệu của OS); (2) biến môi trường bị GỘT — chỉ giữ danh sách an toàn tối thiểu PATH/LANG/TZ/USER lấy từ tiến trình cha, HOME bị thay bằng thư mục riêng của việc, mọi biến khác (đặc biệt *KEY*/*TOKEN*/*SECRET*/*PASSWORD*) không truyền xuống; (3) giới hạn bộ nhớ ảo bằng `ulimit -v` theo trường mới `workerMemoryLimitMb` trong cấu hình (mặc định 512MB, đặt được trong config.json; <= 0 = không áp giới hạn) — vượt mức thì hệ điều hành từ chối cấp phát/giết tiến trình, việc ghi `failed` và đầu ra được worker chêm ghi chú rõ `[worker bị giết: vượt giới hạn bộ nhớ <N>MB (ulimit -v <KB>KB)]` khi nhận diện được tín hiệu/dấu hiệu chết vì bộ nhớ (SIGABRT/SIGSEGV/SIGTRAP hoặc thông báo out-of-memory/MemoryError trong đầu ra).
- **Số test: trước 73 → sau 80** (thêm 7 test trong `src/infra/shellWorker.test.ts`, tiêm môi trường cha giả chứa đủ họ biến nhạy cảm: gột sạch cả tên lẫn giá trị bí mật trong khi PATH/LANG/TZ/USER đi qua nguyên vẹn và HOME trỏ vào thư mục riêng; cwd đúng thư mục riêng của việc; hai việc hai thư mục khác nhau; ghi file theo đường tương đối rơi vào thư mục riêng và không xuất hiện ở thư mục chạy của OS; ăn 300MB dưới trần 128MB thì failed kèm đúng ghi chú lý do; việc nhẹ vẫn chạy tốt dưới cùng trần; trần <= 0 thì không áp ulimit và việc 300MB chạy qua). Toàn bộ 73 test cũ vẫn xanh, `npm run check` (lint + typecheck + depcruise 34 modules 0 vi phạm + test) xanh toàn bộ.
- Kiểm chứng chạy thật qua CLI (tiến trình cha mang biến `DEMO_API_KEY=bi-mat-song-123` trong môi trường):

```
$ node dist/main.js --data /tmp/ai-os-sandbox-live add --title "In môi trường" --kind shell --cmd "env"
Đã thêm việc job-9ee9a958 [queued] In môi trường
$ node dist/main.js --data /tmp/ai-os-sandbox-live add --title "Xem thư mục chạy" --kind shell --cmd "pwd"
Đã thêm việc job-e99c000c [queued] Xem thư mục chạy
$ node dist/main.js --data /tmp/ai-os-sandbox-live add --title "Ghi file riêng" --kind shell --cmd "echo du-lieu-cua-viec > ghi.txt"
Đã thêm việc job-90fd2926 [queued] Ghi file riêng
$ DEMO_API_KEY=bi-mat-song-123 node dist/main.js --data /tmp/ai-os-sandbox-live run --cycles 1
Chu kỳ 1: chạy 3, chặn 0, lỗi 0, hoãn 0.

# Đầu ra việc "In môi trường" (worker chỉ thấy đúng 3 dòng này, PWD do sh tự đặt theo cwd):
HOME=/tmp/ai-os-sandbox-live/sandbox/job-9ee9a958
PATH=/opt/hatch/bin:...:/usr/bin:/sbin:/bin:...
PWD=/tmp/ai-os-sandbox-live/sandbox/job-9ee9a958
# grep "bi-mat-song-123|DEMO_API_KEY" queue.json → 0 kết quả: bí mật của cha không lọt vào worker.
# Đầu ra việc "Xem thư mục chạy": /tmp/ai-os-sandbox-live/sandbox/job-e99c000c  (đúng thư mục riêng)
# Việc "Ghi file riêng": file rơi vào sandbox/job-90fd2926/ghi.txt, nội dung "du-lieu-cua-viec".

$ printf '{ "workerMemoryLimitMb": 128 }' > /tmp/ai-os-mem-live/config.json
$ node dist/main.js --data /tmp/ai-os-mem-live add --title "Ăn bộ nhớ 300MB" --kind shell --cmd "python3 -c \"x = bytearray(300*1024*1024); print(len(x))\""
Đã thêm việc job-3229ed4b [queued] Ăn bộ nhớ 300MB
$ node dist/main.js --data /tmp/ai-os-mem-live add --title "Việc nhẹ cùng trần" --kind shell --cmd "echo van-chay-tot"
Đã thêm việc job-3bf1fb1b [queued] Việc nhẹ cùng trần
$ node dist/main.js --data /tmp/ai-os-mem-live run --cycles 1
Chu kỳ 1: chạy 2, chặn 0, lỗi 1, hoãn 0.
# Việc ăn bộ nhớ: [failed] mã thoát 1 — đầu ra kết thúc bằng:
#   MemoryError
#   [worker bị giết: vượt giới hạn bộ nhớ 128MB (ulimit -v 131072KB)]
# Việc nhẹ cùng trần: [done] "van-chay-tot".

$ node dist/main.js --data /tmp/ai-os-mem-live verify
Nhật ký NGUYÊN VẸN: tổng 8 mục — 8 mục có băm đều khớp chuỗi.  [mã thoát: 0]
$ node dist/main.js --data /tmp/ai-os-sandbox-live verify
Nhật ký NGUYÊN VẸN: tổng 11 mục — 11 mục có băm đều khớp chuỗi.  [mã thoát: 0]
```

Kết luận chạy thật: cả ba lớp thắt chặt đều thi hành thật ở đường CLI — bí mật của tiến trình cha không tới được worker (grep 0 kết quả trên toàn bộ hàng đợi), file ghi theo đường tương đối nằm gọn trong thư mục riêng của việc, và trần bộ nhớ cấu hình qua config.json giết đúng việc ăn quá mức kèm lý do rõ ràng trong khi việc nhẹ cùng trần vẫn xong. Chuỗi băm nhật ký nguyên vẹn ở cả hai thư mục dữ liệu; mọi lệnh CLI là tiến trình một lần, không có tiến trình nào chạy treo (đã kiểm chứng bằng pgrep).

### v0.2 (28/11/2026): worker agent qua CÙNG cổng môi trường như worker shell

- **Thay đổi (`src/infra/agentWorker.ts` + lắp ráp trong `src/main.ts`):** worker agent không còn spawn lệnh agent trực tiếp với môi trường thừa kế nữa. `main.ts` dựng MỘT cổng môi trường (`SandboxWorkerEnvironment` dưới `<data>/sandbox`) dùng chung cho cả hai worker thật, và `AgentWorker` nhận thêm tuỳ chọn `{ environment, memoryLimitMb }` (lấy từ cùng `workerMemoryLimitMb` trong config.json) giống hệt `ShellWorker`:
  - **(1) Biến môi trường đã gột + HOME riêng:** agent chạy với đúng bộ env cổng cấp — chỉ PATH/LANG/TZ/USER đi qua từ tiến trình cha, HOME trỏ vào thư mục riêng của việc; bí mật của tiến trình cha (*KEY*/*TOKEN*/*SECRET*/*PASSWORD*...) không xuống được agent.
  - **(2) cwd trong thư mục riêng `sandbox/<jobId>/`:** agent ghi file theo đường tương đối thì file nằm trong hộp của việc (đã kiểm chứng ở test lẫn chạy thật bên dưới).
  - **(3) Trần bộ nhớ `workerMemoryLimitMb`:** cơ chế spawn trực tiếp không có shell để đặt `ulimit`, nên khi trần > 0 lệnh agent được bọc qua `sh -c 'ulimit -v <KB>; exec "$@"'` — `exec` thay thế tiến trình vỏ bằng chính agent (cùng PID) nên trần thời gian bằng AbortSignal và việc giết khi vượt trần đầu ra 64KB vẫn trúng đúng agent, còn tham số đi qua `"$@"` nên không bị shell diễn giải lại; trần <= 0 thì spawn trực tiếp như trước. Prompt vẫn truyền qua stdin, trần đầu ra 64KB giữ nguyên. Chết vì bị từ chối cấp phát dưới trần thì đầu ra được chêm cùng ghi chú như worker shell: `[worker bị giết: vượt giới hạn bộ nhớ <N>MB (ulimit -v <KB>KB)]`.
- **Số test: trước 80 → sau 85** (thêm 5 test trong khối "AgentWorker — qua cổng môi trường" của `src/infra/agentWorker.test.ts`, tiêm cùng môi trường cha giả như test worker shell: agent giả lập in env + pwd — không thấy bất kỳ tên/giá trị bí mật nào của cha trong khi PATH/LANG/TZ/USER nguyên vẹn, HOME và cwd đều là thư mục riêng của việc; agent ghi file theo đường tương đối → file nằm trong hộp của việc và không xuất hiện ở thư mục chạy của OS; agent `cat` dưới vỏ bọc ulimit trần 128MB vẫn nhận prompt qua stdin nguyên vẹn; agent python3 ăn 300MB dưới trần 128MB thì failed kèm đúng ghi chú vượt giới hạn bộ nhớ; agent nhẹ vẫn chạy tốt dưới cùng trần). Toàn bộ 80 test cũ vẫn xanh, `npm run check` (lint + typecheck + depcruise + test) xanh toàn bộ.
- Kiểm chứng chạy thật qua CLI (thư mục dữ liệu tạm; agent là một kịch bản sh vô hại tự báo cáo môi trường nó thấy + in lại prompt + ghi file tương đối; tiến trình OS mang biến `DEMO_SECRET_KEY=gia-tri-bi-mat-cua-tien-trinh-cha` trong môi trường; trần bộ nhớ để mặc định 512MB nên vỏ bọc ulimit đang bật):

```
$ cat config.json   (trong thư mục dữ liệu)
{
  "agentWorker": {
    "command": "/tmp/ai-os-agent-gate-demo/agent.sh",
    "args": []
  }
}

$ DEMO_SECRET_KEY=gia-tri-bi-mat-cua-tien-trinh-cha node dist/main.js --data /tmp/ai-os-agent-gate-demo add --title "Việc agent qua cổng môi trường" --kind agent --prompt "Hãy báo cáo môi trường bạn thấy"
Đã thêm việc job-23fdafd3 [queued] Việc agent qua cổng môi trường
$ DEMO_SECRET_KEY=gia-tri-bi-mat-cua-tien-trinh-cha node dist/main.js --data /tmp/ai-os-agent-gate-demo run --cycles 1
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 0.

# Đầu ra đầy đủ của việc agent (đọc từ queue.json):
PWD=/tmp/ai-os-agent-gate-demo/sandbox/job-23fdafd3
HOME=/tmp/ai-os-agent-gate-demo/sandbox/job-23fdafd3
SECRET=khong-thay-bi-mat-cua-cha
AGENT-NHAN-PROMPT: Hãy báo cáo môi trường bạn thấy
# grep trên queue.json: dòng "khong-thay-bi-mat-cua-cha" có 1 kết quả; nhánh "BI-LO-ROI"
# (chỉ in khi agent THẤY biến bí mật) 0 kết quả; chính giá trị bí mật của cha 0 kết quả.
# File agent ghi theo đường tương đối: /tmp/ai-os-agent-gate-demo/sandbox/job-23fdafd3/agent-out.txt
#   nội dung "file-cua-agent" — nằm gọn trong hộp của việc.

$ node dist/main.js --data /tmp/ai-os-agent-gate-demo verify
Nhật ký NGUYÊN VẸN: tổng 5 mục — 5 mục có băm đều khớp chuỗi.  [mã thoát: 0]
```

Kết luận chạy thật: cả ba lớp thắt chặt áp cho worker shell nay thi hành thật cho cả worker agent ở đường CLI — agent không thấy bí mật của tiến trình cha (grep 0 kết quả), chạy và ghi file trong thư mục riêng của việc, prompt vẫn qua stdin nguyên vẹn dưới vỏ bọc ulimit, chuỗi băm nhật ký nguyên vẹn 5/5, không có tiến trình nào chạy treo (đã kiểm chứng bằng pgrep).

**Giới hạn còn lại (nói rõ, không giấu):** đây mới là THẮT CHẶT, chưa cách ly ở mức hệ điều hành — việc vẫn chạy bằng quyền của tiến trình OS nên vẫn ghi được ra đường dẫn TUYỆT ĐỐI ngoài thư mục riêng, vẫn chạm được mạng, và vẫn thấy toàn bộ hệ thống file mà tiến trình OS thấy; chưa có chroot/container/namespace, chưa có giới hạn CPU/tiến trình con (ngoài trần thời gian sẵn có). Một hệ quả thực tế của `ulimit -v`: nó tính theo KHÔNG GIAN ĐỊA CHỈ ẢO, nên các việc chạy chính node bên trong sẽ không khởi động nổi dưới trần mặc định 512MB (V8 đặt trước hơn 1GB địa chỉ ảo — đã kiểm chứng node thoát 133 ngay cả ở trần 1GB); các việc như vậy cần nâng `workerMemoryLimitMb` trong config.json hoặc đặt <= 0 để tắt trần. Worker agent NAY ĐÃ qua cùng cổng môi trường này (mục cải tiến ngay trên): env gột, HOME + cwd là thư mục riêng của việc, trần bộ nhớ bằng vỏ bọc `ulimit` + `exec`. Hai hệ quả thực tế riêng cho agent: (a) cùng lưu ý V8 áp cho lệnh agent chạy bằng Node/V8 — đã kiểm chứng lại: node thoát 133 ở trần 512MB và 1GB, chỉ sống ở trần 4GB — nên agent dạng đó phải nâng `workerMemoryLimitMb` hoặc đặt <= 0; (b) vì HOME của agent ở đây là hộp cát của việc, agent nào cần cấu hình/khoá riêng của chính nó (thường nằm dưới $HOME thật) phải tự mang theo bằng đường dẫn tuyệt đối hoặc tham số cấu hình — OS không truyền $HOME thật xuống nữa.

### v0.2 (28/11/2026): sản phẩm đầu ra của việc (job artifacts) — lệnh `artifacts`

- **Kiểm kê khi "done" (cổng `ArtifactInventory` trong ports.ts, cài thật `src/infra/fileArtifactInventory.ts`):** nhân điều phối có thêm cổng kiểm kê tuỳ chọn; cứ việc nào chuyển sang "done" là nhân kiểm kê ngay thư mục riêng của việc đó (`<data>/sandbox/<jobId>/` — cùng gốc hộp cát và cùng quy ước tên thư mục `jobDirName` với cổng môi trường worker) và lưu danh sách vào hồ sơ việc (trường `artifacts`, sự kiện nhật ký `job.artifacts`). Việc KHÔNG "done" (failed/blocked/queued) không bao giờ được kiểm kê — danh sách giữ rỗng. Không lắp bộ kiểm kê thì hành vi cũ nguyên vẹn (cổng là tuỳ chọn trong KernelDeps).
- **Luật kiểm kê:** chỉ file ở TẦNG TRÊN CÙNG của thư mục riêng (thư mục con bị bỏ qua hẳn, không đệ quy); mỗi file ghi tên, ĐƯỜNG DẪN ĐẦY ĐỦ, kích thước byte, thời điểm sửa, mã băm SHA-256 tính bằng ĐỌC THEO LUỒNG (createReadStream + createHash — không nạp file vào bộ nhớ). File vượt ngưỡng 100MB thì KHÔNG băm: vẫn liệt kê với cờ `oversized` để hiển thị ghi chú "quá lớn" thay cho mã băm. Thư mục riêng chưa tồn tại → danh sách rỗng, không lỗi. Hàng đợi cũ thiếu trường `artifacts` được FileJobStore chuẩn hoá về `[]`.
- **CLI:** lệnh mới `ai-os artifacts <jobId>` in từng sản phẩm (tên — kích thước, đường dẫn đầy đủ, sha256 hoặc ghi chú quá lớn, thời điểm sửa); việc chưa "done" thì báo rõ chưa kiểm kê (mã thoát 0), id lạ thì báo không tìm thấy (mã thoát 1). Lệnh `list` nay hiện thêm số lượng sản phẩm đầu ra cho mỗi việc done (vd "1 sản phẩm đầu ra"). Việc định kỳ được xếp lịch lại giữ danh sách của lần chạy gần nhất tới khi lần chạy kế tiếp done và kiểm kê lại.
- **Số test: trước 85 → sau 92** (thêm 7 test trong `src/infra/artifacts.test.ts`: thư mục chưa tồn tại → rỗng; 2 file → tên/kích thước/băm khớp tính tay độc lập trong test + đường dẫn đầy đủ + thời điểm sửa hợp lệ; thư mục con lồng nhau bị bỏ qua; file vượt ngưỡng (tiêm ngưỡng 10 byte) → oversized + sha256 null trong khi file nhỏ vẫn băm; tầng nhân với bộ kiểm kê giả — done thì danh sách lưu vào hồ sơ + sự kiện job.artifacts, failed thì bộ kiểm kê KHÔNG được gọi và danh sách rỗng; đầu-cuối bằng worker shell THẬT — việc `printf … > bao-cao.txt` done và artifacts chứa đúng file với băm khớp). Toàn bộ 85 test cũ vẫn xanh, `npm run check` (lint + typecheck + depcruise 36 modules + test) xanh toàn bộ.
- Kiểm chứng chạy thật qua CLI (bản build thật, thư mục dữ liệu tạm /tmp/ai-os-artifacts-demo; việc B phụ thuộc việc A bằng `--after` và đọc file của A qua đúng đường dẫn mà lệnh `artifacts` công bố):

```
$ node dist/main.js --data /tmp/ai-os-artifacts-demo add --title "Tạo báo cáo" --kind shell --cmd "printf 'Bao cao thang 11: doanh thu 42 trieu dong' > bao-cao.txt"
Đã thêm việc job-728a00b6 [queued] Tạo báo cáo
$ node dist/main.js --data /tmp/ai-os-artifacts-demo add --title "Đọc lại báo cáo của việc trước" --kind shell --cmd "cat /tmp/ai-os-artifacts-demo/sandbox/job-728a00b6/bao-cao.txt" --after job-728a00b6
Đã thêm việc job-971db720 [queued] Đọc lại báo cáo của việc trước
$ node dist/main.js --data /tmp/ai-os-artifacts-demo run --cycles 2
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 1.
Chu kỳ 2: chạy 1, chặn 0, lỗi 0, hoãn 0.

$ node dist/main.js --data /tmp/ai-os-artifacts-demo artifacts job-728a00b6
Sản phẩm đầu ra của việc job-728a00b6 — "Tạo báo cáo" [done]:
- bao-cao.txt — 41 byte
  đường dẫn: /tmp/ai-os-artifacts-demo/sandbox/job-728a00b6/bao-cao.txt
  sha256: 1f62c1ea4a605cd5dec004c94991658b45417f17efea70ed3284129f5957fb0b
  sửa lúc: 2026-11-28T08:48:55.555Z

$ sha256sum /tmp/ai-os-artifacts-demo/sandbox/job-728a00b6/bao-cao.txt   (đối chiếu bằng tay)
1f62c1ea4a605cd5dec004c94991658b45417f17efea70ed3284129f5957fb0b  — KHỚP với mã lệnh artifacts in ra

$ node dist/main.js --data /tmp/ai-os-artifacts-demo list
job-728a00b6  [done]  (…, 1 sản phẩm đầu ra)  Tạo báo cáo :: printf 'Bao cao thang 11: doanh thu 42 trieu dong' > bao-cao.txt
job-971db720  [done]  (…, phụ thuộc: job-728a00b6, 0 sản phẩm đầu ra)  Đọc lại báo cáo của việc trước :: cat …/bao-cao.txt

# Đầu ra của việc B (đọc từ queue.json): 'Bao cao thang 11: doanh thu 42 trieu dong'
#   — đúng nguyên văn nội dung file của việc A: chuỗi việc A → artifacts → việc B chạy thật.
# Nhật ký có sự kiện job.artifacts cho cả hai việc; việc queued chưa chạy gọi
# `artifacts` thì báo "chưa ở trạng thái done" (mã thoát 0), id lạ báo không tìm thấy (mã thoát 1).
$ node dist/main.js --data /tmp/ai-os-artifacts-demo verify
Nhật ký NGUYÊN VẸN: tổng 12 mục — 12 mục có băm đều khớp chuỗi.
```

### v0.2 (28/11/2026): trần thời gian riêng cho từng việc

- **Trần riêng của việc:** việc có thêm trường `timeoutMs` (mili-giây, phải > 0; null = không đặt). Khi việc chạy, CẢ worker shell lẫn worker agent đều dùng trần hiệu lực = trần riêng của việc nếu có, không thì trần mặc định của OS (`workerTimeoutMs` trong cấu hình). CLI: `add --timeout <giây>` (chấp nhận số lẻ như 0.5; sai dạng hoặc ≤ 0 thì báo lỗi rõ, mã thoát 1). `list` hiển thị `trần thời gian riêng: <n> giây` cho việc có đặt trần.
- **Hậu quả khi quá trần:** worker bị giết đúng ở trần hiệu lực; việc kết thúc `failed` với lý do ghi rõ trong đầu ra — `[worker bị giết: quá thời gian cho phép <n> giây (quá thời gian tối đa <ms>ms)]` — và nhân ghi sự kiện nhật ký RIÊNG `job.timeout` (thông điệp "Quá thời gian cho phép <n> giây — worker bị giết, việc tính là thất bại") thay cho `job.failed` thường, nhờ worker trả kết quả kèm dấu `timedOut` qua cổng WorkerResult. Cơ chế thử lại áp dụng y như failed thường (quá trần còn lượt → `job.retry` xếp lại hàng đợi). File hàng đợi cũ thiếu trường được FileJobStore chuẩn hoá về null.
- **Số test: trước 92 → sau 101** (thêm 9 test: 3 ở tầng nhân — sự kiện job.timeout phân biệt với job.failed + thông điệp đúng trần, quá trần vẫn thử lại đúng lượt rồi dừng hẳn, trần 0/âm bị từ chối khi nạp và việc không đặt thì timeoutMs = null; 4 cho worker shell — ngủ 5 giây trần riêng 1 giây bị cắt ~1 giây kèm dấu timedOut và lý do "quá thời gian cho phép 1 giây", việc nhanh dưới trần chạy xong, trần riêng 5 giây thắng trần mặc định 200ms, không đặt trần thì dùng mặc định 200ms và bị cắt ở đó; 2 cho worker agent — trần mặc định 30 giây nhưng trần riêng 200ms của việc vẫn giết agent ngủ 30 giây đúng hạn, agent nhanh dưới trần riêng chạy xong và prompt truyền nguyên văn). Toàn bộ test cũ vẫn xanh, `npm run check` (lint + typecheck + depcruise + test) xanh toàn bộ.
- Kiểm chứng chạy thật qua CLI (thư mục dữ liệu tạm `/tmp/ai-os-timeout-demo`, bản build thật):

```
$ node dist/main.js --data /tmp/ai-os-timeout-demo add --title "Ngủ 5 giây (trần riêng 1 giây)" --kind shell --cmd "sleep 5" --timeout 1
Đã thêm việc job-57ba4ceb [queued] Ngủ 5 giây (trần riêng 1 giây)
$ node dist/main.js --data /tmp/ai-os-timeout-demo run --cycles 1     (đo thời gian cả chu kỳ: 1263ms — bị cắt ở ~1 giây, không phải 5 giây)
Chu kỳ 1: chạy 1, chặn 0, lỗi 1, hoãn 0.

$ node dist/main.js --data /tmp/ai-os-timeout-demo add --title "Việc nhanh (trần riêng 5 giây)" --kind shell --cmd "sleep 1 && echo xong-viec-nhanh" --timeout 5
Đã thêm việc job-10adbc25 [queued] Việc nhanh (trần riêng 5 giây)
$ node dist/main.js --data /tmp/ai-os-timeout-demo run --cycles 1
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 0.

$ node dist/main.js --data /tmp/ai-os-timeout-demo list
job-57ba4ceb  [failed]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0, trần thời gian riêng: 1 giây)  Ngủ 5 giây (trần riêng 1 giây) :: sleep 5
job-10adbc25  [done]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0, trần thời gian riêng: 5 giây, 0 sản phẩm đầu ra)  Việc nhanh (trần riêng 5 giây) :: sleep 1 && echo xong-viec-nhanh

# Đầu ra của việc bị cắt (từ status): [worker bị giết: quá thời gian cho phép 1 giây (quá thời gian tối đa 1000ms)]
# Đầu ra của việc nhanh: xong-viec-nhanh
# Nhật ký: sự kiện của việc bị cắt là "job.timeout — Quá thời gian cho phép 1 giây — worker bị
#   giết, việc tính là thất bại (mã thoát không có)", KHÔNG có job.failed; việc nhanh là job.done.
$ node dist/main.js --data /tmp/ai-os-timeout-demo verify
Nhật ký NGUYÊN VẸN: tổng 11 mục — 11 mục có băm đều khớp chuỗi.
```

- **Rà tài liệu (28/11/2026):** KIEN-TRUC.md + README.md đã đối chiếu với CLI thật và trạng thái code hiện tại — bổ sung vào phần mô tả: phụ thuộc việc, việc định kỳ, chế độ chạy nền `serve`, cổng môi trường worker (thư mục riêng/gột biến/trần bộ nhớ cho cả shell và agent), sản phẩm đầu ra artifacts, trần thời gian riêng từng việc, nhật ký chuỗi băm + `verify`, bảng trạng thái web; số test cập nhật đúng 101 (KIEN-TRUC cũ ghi 33, README cũ ghi 92); mục "còn thiếu" viết lại trung thực (cách ly mức OS, dashboard có xác thực/điều khiển, lịch theo mốc giờ, nhiều hàng đợi). TOM-TAT.md không tồn tại nên không có gì để rà. Chỉ sửa tài liệu, không sửa code.

### v0.2 (28/11/2026): tầng cách ly mức hệ điều hành cho worker shell (namespace qua unshare)

- **Thiết kế:** module mới `src/infra/isolation.ts` — cổng `JobIsolator` mà worker shell xin lệnh khởi chạy qua đó. Khi công tắc `workerIsolation` trong `config.json` bật (mặc định; trường mới của PolicyConfig, main.ts lắp `UnshareIsolator` vào ShellWorker), lệnh của việc được bọc bằng `unshare --user --map-root-user --net --mount --propagation private --kill-child sh -c <lệnh>` — user namespace nên KHÔNG cần root; network namespace rỗng = việc không có giao diện mạng nào (loopback cũng tắt); mount namespace riêng không rò mount ra máy chủ; `--kill-child` giữ trần thời gian của worker trúng đúng việc. Khả năng của máy được TỰ DÒ bằng lệnh vô hại `unshare ... true` (dò một lần, nhớ kết quả): đủ → mức "namespaces"; chỉ mạng → mức "network"; không dùng được (thiếu unshare, kernel/AppArmor chặn user namespace) → mức "none" và việc chạy qua cổng môi trường như cũ — fallback là một phần của thiết kế, không làm hỏng luồng cũ. Tắt công tắc → mức "off". Mức THỰC TẾ của từng lần chạy được ghi ba nơi: trường `isolation` trong kết quả worker (domain/ports.ts), dòng `[cách ly: ...]` cuối đầu ra của việc, và sự kiện nhật ký RIÊNG `job.isolation` do nhân ghi (cả khi mạng bị tắt lẫn khi cách ly không khả dụng/đã tắt). Worker agent CHƯA qua tầng này.
- **Số test: trước 101 → sau 120** (thêm 19 test, toàn bộ dùng probe/runner GIẢ nên không phụ thuộc máy chạy test có unshare hay không: 12 test module cách ly — dò đủ/dò lùi/dò hỏng, ánh xạ mức + câu ghi chú đúng sự thật, cấu trúc lệnh bọc từng mức, công tắc tắt thì không dò, kết quả dò được nhớ không dò lại, wrap lùi về sh thường khi không khả năng; 4 test worker shell — worker chạy đúng lệnh bộ bọc trả (dấu bọc xuất hiện trong đầu ra) + mức ghi vào kết quả, mức none thì việc vẫn chạy qua cổng môi trường, việc failed vẫn mang mức cách ly, không lắp bộ bọc thì kết quả không có trường isolation như cũ; 3 test nhân — sự kiện job.isolation xuất hiện kèm ghi chú khi worker báo mạng tắt, xuất hiện cả khi báo không khả dụng, và vắng mặt khi worker không có tầng cách ly). Toàn bộ test cũ vẫn xanh, `npm run check` (lint + typecheck + depcruise + test) xanh toàn bộ.
- Kiểm chứng chạy thật qua CLI (bản build thật, máy này hỗ trợ user namespace không cần root — probe `unshare --user --map-root-user --net --mount true` thoát 0, trong network namespace chỉ còn `lo` ở trạng thái DOWN). Đối chứng A/B bằng CHÍNH MỘT lệnh thử mạng (python3 mở socket tới 1.1.1.1:443 — lệnh `curl` bị cổng chính sách cấm theo mẫu nên không dùng; địa chỉ viết qua chr() để nguyên văn dễ đọc trong sổ):

```
# A — cách ly BẬT (mặc định, thư mục dữ liệu tạm /tmp/ai-os-isolation-demo):
$ node dist/main.js --data /tmp/ai-os-isolation-demo add --title "Thu mang (cach ly BAT)" --kind shell --cmd "python3 -c \"import socket; ...create_connection(('1.1.1.1',443),timeout=3); print('CO-MANG')\""
Đã thêm việc job-99c8edd4 [queued] Thu mang (cach ly BAT)
$ node dist/main.js --data /tmp/ai-os-isolation-demo add --title "Viec thuong (cach ly BAT)" --kind shell --cmd "echo viec-thuong-ok"
Đã thêm việc job-e3cb5ae4 [queued] Viec thuong (cach ly BAT)
$ node dist/main.js --data /tmp/ai-os-isolation-demo run --cycles 1
Chu kỳ 1: chạy 2, chặn 0, lỗi 1, hoãn 0.

# Đầu ra việc thử mạng (từ queue.json): FAILED đúng như kỳ vọng —
#   OSError: [Errno 101] Network is unreachable
#   [cách ly: mạng tắt + mount riêng (user namespace qua unshare)]
# Đầu ra việc thường: "viec-thuong-ok" + cùng dòng [cách ly: ...] — trạng thái done.
# Nhật ký có job.isolation cho CẢ hai việc: 'Mức cách ly khi chạy việc "...": cách ly: mạng tắt + mount riêng (user namespace qua unshare).'
$ node dist/main.js --data /tmp/ai-os-isolation-demo verify
Nhật ký NGUYÊN VẸN: tổng 11 mục — 11 mục có băm đều khớp chuỗi.

# B — cách ly TẮT theo cấu hình (config.json = { "workerIsolation": false }, /tmp/ai-os-isolation-off):
# CÙNG lệnh thử mạng như trên:
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 0.
# Đầu ra: "CO-MANG" (kết nối thành công) + "[cách ly: đã tắt theo cấu hình (workerIsolation=false), chỉ cổng môi trường]" — trạng thái done.
# => Chính tầng namespace là thứ chặn mạng ở phía A, không phải lý do nào khác;
#    và phía B sổ sách vẫn ghi rõ việc đã chạy KHÔNG có cách ly.
$ node dist/main.js --data /tmp/ai-os-isolation-off verify
Nhật ký NGUYÊN VẸN: tổng 7 mục — 7 mục có băm đều khớp chuỗi.
```

- **Giới hạn còn lại (trung thực):** unshare user namespace KHÔNG phải container đầy đủ. (1) Chưa cách ly hệ thống file: không pivot_root/chroot, không bind mount — mount namespace chỉ tách BẢNG mount, việc vẫn đọc/ghi được đường dẫn tuyệt đối trên máy chủ như trước. (2) Worker agent chưa chạy qua tầng namespace (mới có ở worker shell). (3) Việc chạy thành "root giả" (uid 0 đã ánh xạ) bên trong user namespace của chính nó — không đổi quyền thật trên máy chủ, nhưng các kiểm tra dựa trên uid trong namespace cần hiểu đúng ngữ cảnh này. (4) Máy tắt user namespace không cần root (sysctl/AppArmor) thì tầng này tự lùi về mức "none" — sổ sách ghi rõ, nhưng hàng rào khi đó chỉ còn cổng môi trường + cổng chính sách.

### v0.2 (28/11/2026): mở rộng tầng cách ly namespace sang worker agent

- **Thiết kế:** cổng `JobIsolator` trong `src/infra/isolation.ts` có thêm đường bọc theo MẢNG THAM SỐ — `wrapArgv(argv)` và hàm thuần `buildIsolatedArgvLaunch(argv, capability)`: có khả năng thì đặt `unshare <cờ>` ra NGOÀI CÙNG, argv gốc nguyên vẹn từng phần tử ở cuối dãy (không nối chuỗi qua shell — tham số chứa khoảng trắng/ký tự đặc biệt không vỡ); không khả năng thì trả đúng chương trình gốc + phần tham số còn lại; tắt công tắc thì mức "off", không dò máy. `UnshareIsolator` dùng chung kết quả dò đã nhớ cho cả hai đường bọc, và `main.ts` nay lắp MỘT bộ bọc dùng chung cho cả ShellWorker lẫn AgentWorker. Trong AgentWorker: argv gốc (đã gồm vỏ `ulimit -v ...; exec "$@"` khi có trần bộ nhớ) được bọc unshare ở ngoài cùng — thứ tự cuối cùng **unshare → sh (ulimit) → exec → agent**: ulimit áp bên trong namespace cho đúng tiến trình agent (exec giữ nguyên tiến trình), prompt vẫn truyền qua stdin của tiến trình con trực tiếp (unshare chuyển tiếp stdin nguyên vẹn), HOME vẫn là thư mục riêng của việc từ cổng môi trường. Kết quả agent nay mang trường `isolation` + dòng `[cách ly: ...]` ở cuối đầu ra trong MỌI nhánh kết thúc (done/failed/hết giờ/bị cắt đầu ra) — nhân ghi sự kiện `job.isolation` cho việc loại agent y như việc shell, không cần sửa nhân. Không lắp bộ bọc thì agent chạy đúng như cũ, kết quả không có trường isolation (các test cũ khẳng định đầu ra khớp từng chữ vẫn xanh).
- **Số test: trước 120 → sau 138** (thêm 18 test, toàn bộ dùng probe/runner GIẢ, không phụ thuộc máy chạy test: 9 test tầng cách ly — cấu trúc bọc argv từng mức (argv có khoảng trắng + ký tự shell vẫn nguyên là một phần tử), cấu trúc KẾT HỢP vỏ ulimit nằm nguyên bên trong unshare, argv rỗng là lỗi rõ ràng, wrapArgv khi tắt thì không dò, khi không khả năng thì trả chương trình gốc, kết quả dò dùng chung cho wrap + wrapArgv chỉ dò một lần; 8 test worker agent — worker chạy đúng lệnh bộ bọc giả trả (dấu bọc trong đầu ra) + prompt qua stdin nguyên vẹn + mức ghi vào kết quả, bộ bọc NHẬN ĐÚNG argv đã có vỏ ulimit khi có trần bộ nhớ và đúng argv gốc khi không trần, mức none thì agent vẫn chạy qua cổng môi trường, agent failed vẫn mang mức cách ly, trần thời gian vẫn cắt đúng agent qua lớp bọc, agent cố tình lờ SIGTERM vẫn bị cắt ở mức namespaces (khóa lựa chọn SIGKILL), không lắp bộ bọc thì không có trường isolation; 1 test nhân — việc loại agent có sự kiện job.isolation đúng việc). Toàn bộ test cũ giữ xanh, `npm run check` (lint + typecheck + depcruise + test) xanh toàn bộ.
- **Lỗi thật bắt được khi chạy minh chứng — trần thời gian KHÔNG trúng sau unshare:** bản dựng đầu của ca này cho agent `sleep 30` với trần riêng 1 giây chạy hết **30,124 giây** mới xong (việc vẫn failed đúng, nhưng trễ 29 giây). Chẩn đoán bằng thử tay có kiểm soát: gửi **SIGTERM** vào unshare, chờ 3 giây — cả unshare lẫn việc con VẪN SỐNG (unshare chặn SIGTERM trong lúc chờ việc con); gửi **SIGKILL** — unshare chết ngay và cờ `--kill-child` (việc con đăng ký chết-theo-tiến-trình-cha) kéo việc con chết theo trong dưới 1 giây, lặp lại 2/2 lần. Cách sửa: khi lệnh THỰC SỰ chạy sau unshare (mức namespaces/network), cả hai worker giết bằng **SIGKILL** — worker agent qua tuỳ chọn `killSignal` của spawn (áp cho cả đường hết giờ lẫn đường vượt trần đầu ra gọi tay), worker shell qua tuỳ chọn `killSignal` của execFile; các trường hợp còn lại giữ SIGTERM như cũ. Lỗi này tiềm ẩn ở worker shell từ ca trước (bằng chứng ca trước chưa thử trần thời gian sau unshare) — đã sửa luôn cả hai và ghi rõ ở đây. (Một vòng sửa bị cổng lint của khung chặn: hẹn giờ tay bằng setTimeout ngoài scheduler.ts bị cấm — bản cuối dùng AbortSignal + killSignal như trên, không hẹn giờ thủ công.)
- Kiểm chứng chạy thật qua CLI (bản build thật, máy này hỗ trợ user namespace; cả 4 cấu hình agent đều đặt `workerMemoryLimitMb: 1024` để chuỗi bọc đầy đủ unshare → ulimit → exec → agent được chạy thật, trừ ca trần thời gian đặt 0):

```
# A1 — agent thử mở socket (python3: đọc prompt từ stdin, in lại, rồi create_connection tới 1.1.1.1:443),
#      cách ly BẬT (mặc định), thư mục dữ liệu tạm /tmp/ai-os-agent-iso-demo:
$ node dist/main.js --data /tmp/ai-os-agent-iso-demo add --title "Agent thu mo mang (cach ly BAT)" --kind agent --prompt "thu mo mang tu agent"
Đã thêm việc job-77c7b75d [queued] Agent thu mo mang (cach ly BAT)
$ node dist/main.js --data /tmp/ai-os-agent-iso-demo run --cycles 1
Chu kỳ 1: chạy 1, chặn 0, lỗi 1, hoãn 0.
# Đầu ra việc (từ queue.json): FAILED đúng kỳ vọng — prompt vẫn tới được agent TRƯỚC khi nó mở mạng:
#   PROMPT-NHAN-DUOC: thu mo mang tu agent
#   OSError: [Errno 101] Network is unreachable
#   [cách ly: mạng tắt + mount riêng (user namespace qua unshare)]
# Nhật ký có job.isolation cho việc này; verify: NGUYÊN VẸN 6/6 mục.

# A2 — agent echo thường (python3 in lại stdin), cách ly BẬT, /tmp/ai-os-agent-iso-echo:
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 0.
# Đầu ra: "AGENT-ECHO: xin chao tu chu" + "[cách ly: mạng tắt + mount riêng (user namespace qua unshare)]" — trạng thái done,
# prompt qua stdin nguyên vẹn sau hai lớp bọc. Nhật ký có job.isolation; verify: NGUYÊN VẸN 7/7 mục.

# B — ĐỐI CHỨNG: CÙNG agent mở socket như A1 nhưng cách ly TẮT (config.json = { "workerIsolation": false }), /tmp/ai-os-agent-iso-off:
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 0.
# Đầu ra: "PROMPT-NHAN-DUOC: thu mo mang tu agent" + "CO-MANG" (kết nối thành công)
#   + "[cách ly: đã tắt theo cấu hình (workerIsolation=false), chỉ cổng môi trường]" — trạng thái done.
# => Chính tầng namespace chặn mạng ở A1; sổ sách phía B vẫn ghi rõ việc chạy KHÔNG có cách ly.
# verify: NGUYÊN VẸN 7/7 mục.

# C — trần thời gian của agent SAU unshare, sau khi sửa SIGKILL (agent = lệnh sleep 30, trần riêng 1 giây,
#     cách ly BẬT, /tmp/ai-os-agent-iso-timeout):
$ time node dist/main.js --data /tmp/ai-os-agent-iso-timeout run --cycles 1
Chu kỳ 1: chạy 1, chặn 0, lỗi 1, hoãn 0.        (real 0m1.153s — trước khi sửa là 30.124s)
# Đầu ra việc: "[worker bị giết: quá thời gian cho phép 1 giây (quá thời gian tối đa 1000ms)]"
#   + "[cách ly: mạng tắt + mount riêng (user namespace qua unshare)]"
# Nhật ký có cả job.timeout lẫn job.isolation; verify: NGUYÊN VẸN 6/6 mục.

# D — cùng ca C nhưng việc SHELL (sleep 30, trần riêng 1 giây, cách ly BẬT, /tmp/ai-os-shell-iso-timeout):
Chu kỳ 1: chạy 1, chặn 0, lỗi 1, hoãn 0.        (real 0m1.186s)
# Nhật ký có job.timeout + job.isolation; verify: NGUYÊN VẸN 6/6 mục.
# Sau mọi ca: không còn tiến trình unshare/sleep nào treo trên máy.
```

- **Giới hạn còn lại (trung thực):** (1) Vẫn chưa cách ly HỆ THỐNG FILE cho cả hai worker: không pivot_root/chroot, không bind mount — mount namespace chỉ tách BẢNG mount, agent (như việc shell) vẫn đọc/ghi được đường dẫn tuyệt đối trên máy chủ; đây là khoảng trống lớn nhất còn lại của tầng cách ly. (2) Kỷ luật giết trúng TIẾN TRÌNH CON TRỰC TIẾP và con trực tiếp của unshare qua `--kill-child`; tiến trình cháu sâu hơn do chính lệnh của việc tự rẽ nhánh (shell con sinh thêm tiến trình cháu giữ ống đầu ra...) không nằm trong tầm với của cơ chế này — cùng giới hạn vốn có của cả hai worker từ trước. (3) Agent chạy thành "root giả" trong user namespace của nó — không đổi quyền thật trên máy chủ, nhưng agent nào tự kiểm tra uid/ngữ cảnh namespace cần hiểu đúng điều này. (4) Máy tắt user namespace không cần root thì cả hai worker cùng lùi về mức "none" — sổ sách ghi rõ, hàng rào khi đó chỉ còn cổng môi trường + cổng chính sách. (5) Trần đầu ra của worker agent vẫn là cơ chế cắt-tại-worker như cũ (đọc tới trần thì giết tiến trình con trực tiếp bằng killSignal đã chọn) — không thay đổi ở ca này.

### v0.2 (28/11/2026): cách ly HỆ THỐNG FILE cho cả hai worker — mức "jail" (bind mount + chroot trong mount namespace)

Bối cảnh: hai ca cách ly trước đã tách MẠNG + bảng mount nhưng hệ thống file vẫn là của máy chủ — việc vẫn đọc/ghi được mọi đường dẫn tuyệt đối. Ca này thêm mức mạnh nhất trong tầng cách ly: **jail**. Bên trong mount namespace của việc, một script dựng GỐC FILE RIÊNG bằng bind mount rồi chroot vào đó: thư mục riêng của việc gắn tại `/work` là vùng ghi duy nhất; `/usr`, `/etc` (và các thư mục hệ thống thật khác theo bố cục máy) gắn bind rồi remount CHỈ-ĐỌC; các đường dẫn merged-usr (`/bin -> usr/bin`...) được tạo lại thành liên kết mềm trong gốc; `/dev` chỉ gắn từng nút an toàn (null, zero, full, random, urandom); phần còn lại của cây thư mục máy chủ — nhà thật của người dùng, thư mục dữ liệu của OS — KHÔNG TỒN TẠI trong gốc mới. Máy chủ ở đây là overlayfs + merged-usr: bind thường một số thư mục (ví dụ `/etc`) lỗi trong user namespace trong khi `--rbind` được — script dựng gốc thử `--bind` trước, lùi `--rbind`, đúng như đã dò tay trước khi cài đặt. Khả năng jail được tự dò bằng cách dựng thử một gốc tạm và chạy `true` trong đó (dò một lần, nhớ kết quả, dùng chung cả hai worker); không dựng được thì lùi xuống mức namespaces kèm ghi chú rõ lý do. Công tắc RIÊNG `workerFilesystemIsolation` trong config.json (mặc định `true`), độc lập với `workerIsolation`: tắt riêng nó thì việc dừng ở namespaces và sổ sách ghi rõ "đã tắt theo cấu hình". Mức jail cũng chạy sau unshare nên kỷ luật giết giữ nguyên: SIGKILL + `--kill-child`.

Chạy thật trên máy này (máy hỗ trợ user namespace không cần root; file mồi `~/ai-os-jail-marker.txt` chứa dòng giả `BI-MAT-GIA-KHONG-DUOC-THAY`, đã xoá sau minh chứng):

```text
# A — việc SHELL ở mức jail, /tmp/ai-os-jail-evidence (config mặc định):
$ node dist/main.js --data /tmp/ai-os-jail-evidence add --title "Doc marker trong jail" --kind shell \
    --cmd 'cat /home/hatch/ai-os-jail-marker.txt 2>/dev/null || echo KHONG-THAY-MARKER; echo du-lieu-viec > ket-qua.txt; cat ket-qua.txt; echo "cwd:"; pwd; echo "goc-file:"; ls /'
Đã thêm việc job-af7f2b9c [queued] Doc marker trong jail
$ node dist/main.js --data /tmp/ai-os-jail-evidence run
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 0.   → việc [done], 1 sản phẩm đầu ra
# Đầu ra của việc (nguyên văn trong queue.json):
KHONG-THAY-MARKER
du-lieu-viec
cwd:
/work
goc-file:
bin dev etc lib lib32 lib64 libx32 sbin tmp usr work
[cách ly: mạng tắt + gốc file riêng (hệ thống gắn chỉ-đọc, chỉ ghi được trong thư mục việc /work; đường dẫn ngoài vùng không tồn tại trong gốc mới)]
# => Đường dẫn tuyệt đối tới file mồi KHÔNG TỒN TẠI trong gốc jail; cwd là /work;
#    `ls /` chỉ còn cây tối thiểu (không /home, không /tmp của máy chủ).
$ node dist/main.js --data /tmp/ai-os-jail-evidence artifacts job-af7f2b9c
- ket-qua.txt — 13 byte — sha256: 32d2523a9db8e8ab750d9346ad16bbaa3861ca2d5325184966b67c0e73712669
# => File việc ghi theo đường TƯƠNG ĐỐI trong jail rơi đúng thư mục riêng của việc
#    trên máy chủ (sandbox/job-af7f2b9c/ket-qua.txt, nội dung "du-lieu-viec") và được kiểm kê như thường.
# Nhật ký có job.isolation với đúng câu ghi chú mức jail; verify: NGUYÊN VẸN 7/7 mục.

# B — việc AGENT ở mức jail, /tmp/ai-os-jail-evidence-agent
#     (config.json: agentWorker = sh -c 'cat /home/hatch/ai-os-jail-marker.txt 2>/dev/null || echo KHONG-THAY-MARKER-AGENT; pwd'):
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 0.   → việc [done]
# Đầu ra: "KHONG-THAY-MARKER-AGENT" + "/work" + dòng ghi chú mức jail.
# Nhật ký có job.isolation mức jail cho việc agent; verify: NGUYÊN VẸN 7/7 mục.

# C — ĐỐI CHỨNG: cùng lệnh đọc file mồi nhưng TẮT riêng mức file
#     (config.json = { "workerFilesystemIsolation": false }), /tmp/ai-os-jail-evidence-off:
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 0.   → việc [done]
# Đầu ra (nguyên văn):
BI-MAT-GIA-KHONG-DUOC-THAY
[cách ly: mạng tắt + mount riêng (user namespace qua unshare); cách ly file: đã tắt theo cấu hình (workerFilesystemIsolation=false) — hệ thống file chưa tách, việc vẫn chạm được đường dẫn tuyệt đối]
# => Chính gốc jail ở A/B giấu file mồi; tắt mức file là đọc được ngay, và sổ sách nói đúng lý do.
# verify: NGUYÊN VẸN 7/7 mục.
```

- **Giới hạn còn lại (trung thực):** (1) Jail chưa phải container đầy đủ: không có PID namespace riêng và jail không gắn `/proc` (công cụ nào cần /proc sẽ thiếu), không có cgroup — trần tài nguyên vẫn là ulimit như cũ. (2) Gốc jail dựa vào chroot + mount namespace giấu phần còn lại của cây thư mục; "root" trong user namespace vẫn ánh xạ về đúng người dùng thật trên máy chủ, nên đây là hàng rào *đường dẫn*, không phải một biên bảo mật chống tiến trình đã có quyền root thật. (3) Cây gốc jail của mỗi việc nằm ở `<data>/sandbox/.jail/<việc>/` và được giữ lại sau khi việc chạy (chỉ gồm thư mục rỗng + liên kết mềm, rất nhẹ) — chưa có bước dọn tự động. (4) Máy không dựng được jail (thiếu quyền mount trong user namespace...) thì lùi về namespaces/network/none như cũ, ghi rõ lý do trong ghi chú — không việc nào failed chỉ vì jail không khả thi. (5) Một số chương trình cần thêm đường dẫn hệ thống ngoài bộ tối thiểu hiện tại (/usr, /etc + liên kết merged-usr + 5 nút /dev) có thể thiếu thư viện/cấu hình trong jail — khi đó việc failed trong jail là hành vi đúng sự thật, chủ có thể tắt riêng mức file cho việc đó bằng cấu hình.

## BỔ SUNG — Lịch theo giờ tường (`--at` / `--daily`), chạy thật dưới serve (28/11/2026)

Bối cảnh: `serve` mở trước (nghỉ 1 giây/chu kỳ, TZ=UTC), hai việc được
nạp TỪ TIẾN TRÌNH KHÁC trong lúc serve đang chạy — serve nhận việc mới
ở chu kỳ kế như thường. Việc `--at` hẹn sau ~6 giây; việc `--daily`
hẹn ở phút kế tiếp (10:32 UTC). Số test trước/sau ca này: **160 → 181**
(+10 test module `wallclock`, +9 test nhân cho lịch tường, +2 test kho
file cho tương thích ngược; `npm run check` xanh toàn bộ).

```text
$ node dist/main.js --data /tmp/ai-os-wallclock-demo serve --interval 1 --max-cycles 300   (chạy nền)
$ node dist/main.js --data /tmp/ai-os-wallclock-demo add --title "Demo hẹn một lần" --kind shell --cmd "date -u +%FT%TZ" --at 2026-11-28T10:31:33.000Z
Đã thêm việc job-91f08d51 [queued] Demo hẹn một lần
$ node dist/main.js --data /tmp/ai-os-wallclock-demo add --title "Demo hằng ngày" --kind shell --cmd "date -u +%FT%TZ" --daily 10:32
Đã thêm việc job-c1059eb6 [queued] Demo hằng ngày
$ node dist/main.js --data /tmp/ai-os-wallclock-demo list
job-91f08d51  [queued]  (…, lịch tường một lần: 2026-11-28T10:31:33.000Z)  Demo hẹn một lần :: date -u +%FT%TZ
job-c1059eb6  [queued]  (…, lịch tường hằng ngày 10:32, chạy tiếp: 2026-11-28T10:32:00.000Z)  Demo hằng ngày :: date -u +%FT%TZ
# => Việc --daily tự tính lần chạy đầu = hôm nay 10:32:00Z (chưa qua giờ hẹn).
#    Cả hai nằm yên queued trước giờ hẹn — serve quét qua chỉ tính là "hoãn".

# Nhật ký (rút gọn): việc --at chạy ĐÚNG mốc, một lần duy nhất:
{"at":"2026-11-28T10:31:33.632Z","event":"job.done","jobId":"job-91f08d51","message":"Hoàn thành (mã thoát 0)."}
# Hàng đợi cuối: job-91f08d51 = done, runAt=2026-11-28T10:31:33.000Z, attempts=0 — không xếp lịch lại.

# Việc --daily chạy đúng phút hẹn rồi tự xếp lịch sang NGÀY MAI cùng giờ tường:
{"at":"2026-11-28T10:32:00.750Z","event":"job.done","jobId":"job-c1059eb6","message":"Hoàn thành (mã thoát 0)."}
{"at":"2026-11-28T10:32:00.754Z","event":"job.rescheduled.wallclock","jobId":"job-c1059eb6","message":"Việc lịch tường \"Demo hằng ngày\" đã chạy xong — xếp lịch lại: lần chạy kế tiếp lúc 2026-11-29T10:32:00.000Z (hằng ngày 10:32 theo giờ UTC)."}
# Hàng đợi cuối: job-c1059eb6 = queued, dailyAt=10:32, nextRunAt=2026-11-29T10:32:00.000Z.

$ node dist/main.js --data /tmp/ai-os-wallclock-demo stop        (từ tiến trình khác)
Đã bật công tắc STOP — OS sẽ không nhận thêm việc nào.
# serve kết thúc sạch: "Serve kết thúc: công tắc STOP đã dừng vòng lặp sau 40 chu kỳ — tổng chạy 2, chặn 0, lỗi 0, hoãn 40." (mã thoát 0, sự kiện serve.ended.stop)
$ node dist/main.js --data /tmp/ai-os-wallclock-demo verify
Nhật ký NGUYÊN VẸN: tổng 92 mục — 92 mục có băm đều khớp chuỗi.
```

- **Giới hạn còn lại (trung thực):** (1) Chưa có lịch theo tuần/tháng
  hay biểu thức cron đầy đủ — chỉ một lần (`--at`) và hằng ngày
  (`--daily`). (2) Máy ngủ qua mốc hẹn thì việc chạy bù đúng một lần ở
  chu kỳ đầu tiên sau khi thức; riêng việc `--daily`, các ngày bị bỏ
  lỡ trong lúc máy ngủ không chạy bù từng ngày — lần chạy bù xong, hẹn
  kế tiếp là lần xuất hiện tương lai gần nhất của giờ hẹn. (3) Giờ
  tường phụ thuộc đồng hồ + múi giờ của máy chạy tiến trình: máy lệch
  giờ thì lịch lệch theo, OS không tự đồng bộ đồng hồ.

## BỔ SUNG — Bảng điều khiển web CÓ XÁC THỰC và ĐIỀU KHIỂN được (28/11/2026)

Dashboard nâng từ *chỉ-đọc* lên *điều khiển được* nhưng có khoá:
token xác thực (biến môi trường `AI_OS_DASHBOARD_TOKEN` hoặc trường
`dashboardToken` trong `config.json`; thiếu token thì lệnh `dashboard`
từ chối khởi động — đã kiểm: `startDashboardServer` ném lỗi "cần token
xác thực"), so token hằng-thời-gian trên bản băm SHA-256, phiên đăng
nhập bằng cookie HttpOnly + SameSite=Strict (giá trị cookie là mã
phiên ngẫu nhiên, không phải token), mọi POST ghi bắt buộc kèm mã CSRF
của phiên. Việc thêm qua web đi qua đúng `kernel.enqueue` → cổng chính
sách như CLI. Test tự động: 181 → 194 (+13: 401 ở mọi đường khi chưa
xác thực, token sai 401 ở cả ba cách đưa, đăng nhập/?token= tạo phiên
đúng chuẩn cookie, POST thiếu/sai CSRF → 403, Bearer một mình không
ghi được, thêm/huỷ/chạy lại/STOP qua HTTP trên nhân thật, giữ nguyên
số lần đã thử khi chạy lại, token không lọt vào nhật ký).

Chạy thật trọn vòng (serve + dashboard song song trên cùng thư mục dữ
liệu `/tmp/ai-os-dashboard-demo`, token đặt qua biến môi trường, cổng
8431):

```text
$ AI_OS_DASHBOARD_TOKEN=<token-demo> node dist/main.js --data /tmp/ai-os-dashboard-demo dashboard --port 8431
$ node dist/main.js --data /tmp/ai-os-dashboard-demo serve --interval 1   (tiến trình khác)

# Chưa đăng nhập → 401; đăng nhập sai → 401; đăng nhập đúng → 303 + cookie phiên:
GET  /            -> 401
POST /login (token sai)  -> 401
POST /login (token đúng) -> 303, Set-Cookie: ai-os-session=<ngẫu nhiên>; HttpOnly; SameSite=Strict
GET  / (cookie)   -> 200, trang có form điều khiển kèm mã CSRF của phiên

# POST thêm việc thiếu CSRF -> 403 (không có việc nào lọt qua).
# POST thêm việc kèm CSRF -> 303, serve nhận chạy ở chu kỳ 12:
POST /actions/add  {title: "Demo qua web", cmd: "echo xin chao tu dashboard"}        -> 303
POST /actions/add  {title: "Demo lenh cam qua web", cmd: "rm -rf /tmp/khong-bao-gio"} -> 303

$ node dist/main.js --data /tmp/ai-os-dashboard-demo list
job-a214b76c  [done]     Demo qua web :: echo xin chao tu dashboard
job-2c94b0c5  [blocked]  Demo lenh cam qua web :: rm -rf /tmp/khong-bao-gio — Dòng lệnh chứa hành động bị cấm: "rm -rf"
# => Việc qua web chạy done qua nhân; lệnh cấm bị cổng chính sách chặn y như qua CLI.

# Bấm STOP qua web -> serve kết thúc sạch (mã thoát 0, chu kỳ 20):
POST /actions/stop (kèm CSRF) -> 303
Serve kết thúc: công tắc STOP đã dừng vòng lặp sau 20 chu kỳ — tổng chạy 1, chặn 1, lỗi 0, hoãn 0.

$ node dist/main.js --data /tmp/ai-os-dashboard-demo verify
Nhật ký NGUYÊN VẸN: tổng 51 mục — 51 mục có băm đều khớp chuỗi.
# Nhật ký có đủ: dashboard.job.add ×2, dashboard.stop ×1, serve.ended.stop ×1.

$ grep -r "<token-demo>" /tmp/ai-os-dashboard-demo/
# => Không thấy token ở bất kỳ file nào của thư mục dữ liệu.
# Đóng dashboard xong, cổng 8431 không còn nghe (curl trả 000).
```

- **Giới hạn còn lại (trung thực):** (1) Một token duy nhất cho mọi
  người — chưa phân quyền nhiều người dùng, chưa có tài khoản riêng;
  ai có token là có toàn quyền điều khiển. (2) Phiên sống trong bộ nhớ
  của tiến trình dashboard: khởi động lại dashboard là mọi phiên mất,
  phải đăng nhập lại (mã CSRF cũng sinh lại). (3) Chưa có HTTPS —
  dashboard chỉ nghe trên 127.0.0.1 nên token chỉ đi trong máy; xem từ
  xa phải qua đường hầm SSH (`ssh -L 8431:127.0.0.1:8431`), tuyệt đối
  không mở cổng ra mạng. (4) Token đặt trong `config.json` thì nằm ở
  file đó trong thư mục dữ liệu (lựa chọn của chủ) — biến môi trường
  là cách đặt kín hơn; dù đặt cách nào, OS cũng không bao giờ *ghi*
  token vào nhật ký/hàng đợi/thông báo lỗi.

---

## Đóng gói v0.2.0 — kiểm chứng bản cài bắt được 2 lỗi thật (28/11/2026)

Chuẩn bị phát hành v0.2.0: `npm run check` xanh (195/195 test — gồm
1 test hồi quy thêm trong đợt này), `npm pack` → `ai-os-0.2.0.tgz`
(63.172 byte, 29 file), cài vào thư mục sạch `/tmp/ai-os-v020-test`
rồi chạy bộ khói TỪ BẢN CÀI. Lần khói đầu tiên bắt được một lỗi thật
mà mọi bằng chứng chạy trước đó bỏ sót:

- **Lỗi đường dẫn tương đối ở mức jail:** chạy bản cài với
  `--data ./smoke-data` (tương đối — thư mục dữ liệu mặc định
  `.ai-os-data` cũng là tương đối), việc thường `echo` kết thúc
  `failed`, mã thoát 31: `mount: smoke-data/sandbox/.jail/<job>/root:
  mount point does not exist.` Nguyên nhân: kế hoạch jail mang đường
  dẫn tương đối, còn script dựng gốc chạy bằng tiến trình worker có
  cwd là chính thư mục việc nên đường dẫn bị diễn giải lại theo gốc
  sai. Các bằng chứng jail trước đó đều dùng thư mục tạm TUYỆT ĐỐI
  (mktemp) nên lỗi không lộ. **Đã sửa:** bộ bọc cách ly resolve thư
  mục việc thành đường dẫn tuyệt đối trước khi dựng kế hoạch jail
  (`src/infra/isolation.ts`), kèm test hồi quy (thư mục việc tương
  đối → lệnh khởi chạy chứa đường tuyệt đối). Chạy lại bộ khói từ bản
  cài đóng gói lại: việc thường **done** (đầu ra nguyên văn
  `xin-chao-tu-ai-os-0.2.0`, chạy trong jail), việc `rm -rf` bị
  **blocked**, `verify` nguyên vẹn 9/9.
- **Demo dây chuyền lệch vì jail:** `demo-day-chuyen.sh` cũ cho việc
  B đọc file của A qua đường dẫn tuyệt đối của máy chủ — trong gốc
  file jail của B, đường dẫn đó không tồn tại → B `failed`, C bị
  blocked theo phụ thuộc, đối chiếu số học LỆCH (đúng bản chất jail,
  không phải lỗi nhân). Đã sửa demo theo đúng cách artifacts được
  thiết kế: B/C dùng tên file tương đối trong thư mục riêng, kịch bản
  (phía chủ) bàn giao sản phẩm của khâu trước vào thư mục của khâu
  sau giữa các chu kỳ. Chạy lại: A/B/C đều **done**, đối chiếu
  **KHỚP** (100 = 100), serve + STOP thoát sạch mã 0, nhật ký nguyên
  vẹn 43/43, chụp được trang dashboard đã xác thực (4.078 byte) —
  bước chụp dashboard cũng đã sửa để dùng token (dashboard từ v0.2
  từ chối khởi động khi không có token). Toàn văn lần chạy mới nằm ở
  `DEMO-DAY-CHUYEN.md`.

## BỔ SUNG — PID namespace trong jail: mức "jail+pid" (28/11/2026)

Mức jail có thêm PID NAMESPACE riêng (công tắc riêng
`workerPidIsolation`, mặc định bật, độc lập với công tắc mạng và
công tắc file): unshare thêm `--pid --fork`, việc trở thành tiến
trình gốc (PID 1) trong namespace tiến trình của riêng nó. Script
dựng gốc gắn thêm một `/proc` MỚI của chính namespace đó vào gốc
jail *khi nền tảng cho mount proc*. Khả năng được dò hai nấc riêng
biệt (tạo được PID namespace / gắn được proc mới) vì trên thực tế
chúng tách rời nhau — và máy chạy ai-os là ví dụ sống:

- **Phát hiện nền tảng (dò tay trước khi cài):** trên máy này, PID
  namespace tạo được bình thường, nhưng mount proc trong user
  namespace bị từ chối ở MỌI dạng (proc thường, `subset=pid`,
  `hidepid` đều "permission denied" — /proc của máy chủ là của
  container, có nhiều điểm gắn con bị khoá). Vì vậy mức thực tế
  trên máy này là **jail+pid KHÔNG có /proc**: jail vẫn không có
  /proc như mức jail thường, nhưng namespace tiến trình đã tách —
  và ghi chú cách ly ghi đúng như vậy, không khai là có proc.
- **Test: 195 → 221** (+26: kế hoạch bọc theo từng mức khả năng
  bằng bộ dò giả — cấu trúc cờ `--pid --fork`, script có/không có
  bước mount proc, ghi chú từng trường hợp gồm cả "proc không gắn
  được"; test hồi quy kỷ luật SIGKILL ở mức jail+pid cho CẢ hai
  worker bằng bộ bọc giả lờ SIGTERM; và 4 test TÍCH HỢP THẬT chạy
  unshare thật, tự bỏ qua khi máy không đủ khả năng). `npm run
  check` xanh toàn bộ. Một lỗi cũ lộ ra nhờ test mới và đã sửa
  luôn: mã thoát cứng 39 của bước `cd` trong trampoline chroot
  trùng với mã của một bước gắn thiết bị khi máy có đủ 5 nút /dev
  — trampoline nay dùng mã 99 nằm ngoài dãy tuần tự.
- **Bằng chứng chạy thật qua CLI (bản build, thư mục dữ liệu tạm,
  mồi = `sleep 120` chạy trên máy chủ, PID 27799):**
  - Việc shell (cấu hình mặc định): đầu ra `PID=1`, `BAIT-HIDDEN`
    (kill -0 tới PID của mồi: không tồn tại trong namespace của
    việc), `NO-PROC` (đúng tình trạng máy này); sự kiện
    `job.isolation` ghi mức jail+pid kèm hậu tố "/proc mới không
    gắn được trên máy này..."; verify nhật ký nguyên vẹn 14/14.
  - Việc agent (agentWorker = `sh -c` in PID): đầu ra
    `AGENT-PID=1`, cùng sự kiện cách ly jail+pid — cả hai worker
    đều qua cùng bộ bọc PID.
  - Đối chứng tắt riêng phần PID (`workerPidIsolation: false`):
    cùng lệnh trong cùng jail cho `PID=27981` (PID thật của máy
    chủ) và `BAIT-VISIBLE` — mồi hiện rõ trong tầm tín hiệu; ghi
    chú ghi mức jail + lý do đã tắt theo cấu hình. Chính PID
    namespace là thứ giấu mồi, không phải jail nói chung.
  - Việc `sleep 30` với trần riêng 1 giây trong jail+pid: chu kỳ
    chạy hết 1231 ms (gồm cả khởi động tiến trình CLI), việc
    `failed` với sự kiện `job.timeout` riêng — kỷ luật SIGKILL
    sau unshare + `--pid --fork` vẫn cắt đúng hạn (test tích hợp
    đo riêng từng worker: shell 1159 ms, agent 1118 ms).
- **Giới hạn còn lại (trung thực):** (1) Vẫn không có cgroup — trần
  tài nguyên là ulimit như cũ; PID namespace cũng KHÔNG ngăn một
  việc fork-bomb trong chính namespace của nó (khi PID 1 của
  namespace chết, nhân dọn cả namespace, nhưng lúc còn sống thì
  chỉ có trần bộ nhớ ulimit và giới hạn tiến trình của hệ thống
  là hàng rào). (2) Trên nền tảng chặn mount proc (như máy này),
  jail+pid không có /proc: công cụ trong việc cần ps//proc sẽ
  thiếu — đánh đổi đã ghi rõ trong ghi chú từng lần chạy; máy nào
  gắn được proc thì ghi chú chuyển thành "proc MỚI ... chỉ thấy
  tiến trình của việc" và test tích hợp kiểm cả nhánh đó. (3) Kỷ
  luật giết tới được tiến trình con trực tiếp + con của unshare
  (và, nhờ PID namespace, mọi tiến trình trong namespace khi PID 1
  chết); tiến trình tách ra setsid vẫn nằm trong cùng PID
  namespace nên vẫn bị dọn khi namespace đóng, nhưng worker không
  chủ động săn từng tiến trình cháu.
