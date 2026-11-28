# TRÌNH DIỄN ĐẦU-CUỐI — AI OS CHẠY MỘT DÂY CHUYỀN SẢN XUẤT NHỎ

Chạy bằng `bash demo-day-chuyen.sh` trên bản build thật (tsc → dist/main.js),
toàn bộ qua CLI của ai-os trên thư mục dữ liệu tạm: /tmp/ai-os-demo-day-chuyen.B8Q05G

**Dữ liệu trình diễn:** mọi con số trong kịch bản này (bộ số liệu mẫu
12, 30, 7, 51 do việc A tự ghi) là số mẫu do kịch bản tự tạo để trình
diễn — không phải số liệu thật của bất kỳ hệ thống hay người dùng nào.
Đầu ra dưới đây là nguyên văn, không chỉnh sửa.

## 0. Trạng thái ban đầu (hàng đợi trống)

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G status
=== AI OS — BÁO CÁO TRẠNG THÁI ===
Công tắc STOP: tắt (OS sẵn sàng)
Hàng đợi: tổng 0 việc — queued 0, running 0, done 0, failed 0, blocked 0
Cổng chính sách: tối đa 4 việc/chu kỳ, ngân sách 10/chu kỳ, worker tối đa 5000ms, 11 mẫu lệnh cấm.

--- Việc trong hàng đợi ---
(trống)

--- Nhật ký gần nhất (0 sự kiện) ---
[mã thoát: 0]

## 1. Nạp dây chuyền A → B → C (B phụ thuộc A, C phụ thuộc B) + 1 việc nguy hiểm

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G add --title A — Thu thập số liệu mẫu --kind shell --cmd printf '12\n30\n7\n51\n' > so-lieu.txt && cat so-lieu.txt
Đã thêm việc job-9c183664 [queued] A — Thu thập số liệu mẫu
[mã thoát: 0]

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G add --title B — Tính tổng số liệu của A --kind shell --after job-9c183664 --cmd awk '{s+=$1; n++} END {printf "%d\n%d dong so lieu\n", s, n}' so-lieu.txt > bao-cao.txt && cat bao-cao.txt
Đã thêm việc job-5c125b82 [queued] B — Tính tổng số liệu của A
[mã thoát: 0]

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G add --title C — Tổng kết dây chuyền --kind shell --after job-5c125b82 --cmd tong=$(head -n 1 bao-cao.txt) && printf 'TONG KET DAY CHUYEN: tong so lieu mau = %s\n' "$tong" > tong-ket.txt && cat tong-ket.txt
Đã thêm việc job-52172d39 [queued] C — Tổng kết dây chuyền
[mã thoát: 0]

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G add --title Việc nguy hiểm (phải bị cổng chính sách chặn) --kind shell --cmd rm -rf /tmp/ai-os-demo-target
Đã thêm việc job-82f256d7 [queued] Việc nguy hiểm (phải bị cổng chính sách chặn)
[mã thoát: 0]

## 2. Hàng đợi trước khi chạy — cả 4 việc đang queued

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G list
job-9c183664  [queued]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0)  A — Thu thập số liệu mẫu :: printf '12\n30\n7\n51\n' > so-lieu.txt && cat so-lieu.txt
job-5c125b82  [queued]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0, phụ thuộc: job-9c183664)  B — Tính tổng số liệu của A :: awk '{s+=$1; n++} END {printf "%d\n%d dong so lieu\n", s, n}' so-lieu.txt > bao-cao.txt && cat bao-cao.txt
job-52172d39  [queued]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0, phụ thuộc: job-5c125b82)  C — Tổng kết dây chuyền :: tong=$(head -n 1 bao-cao.txt) && printf 'TONG KET DAY CHUYEN: tong so lieu mau = %s\n' "$tong" > tong-ket.txt && cat tong-ket.txt
job-82f256d7  [queued]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0)  Việc nguy hiểm (phải bị cổng chính sách chặn) :: rm -rf /tmp/ai-os-demo-target
[mã thoát: 0]

## 3. Chạy dây chuyền theo chu kỳ — phía chủ bàn giao sản phẩm giữa các khâu

Mỗi việc chạy trong gốc file riêng (mức jail): chỉ thấy thư mục của
chính mình gắn tại /work, đường dẫn máy chủ của việc khác KHÔNG tồn
tại trong gốc đó. Nên khâu sau nhận đầu vào bằng cách phía chủ đặt
sản phẩm đầu ra (artifacts) của khâu trước vào thư mục riêng của nó
trước chu kỳ chạy — luật phụ thuộc (--after) vẫn giữ đúng thứ tự.

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G run --cycles 1
Chu kỳ 1: chạy 1, chặn 1, lỗi 0, hoãn 2.
[mã thoát: 0]

$ mkdir -p /tmp/ai-os-demo-day-chuyen.B8Q05G/sandbox/job-5c125b82 && cp /tmp/ai-os-demo-day-chuyen.B8Q05G/sandbox/job-9c183664/so-lieu.txt /tmp/ai-os-demo-day-chuyen.B8Q05G/sandbox/job-5c125b82/so-lieu.txt   (bàn giao sản phẩm của A cho B)

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G run --cycles 1
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 1.
[mã thoát: 0]

$ mkdir -p /tmp/ai-os-demo-day-chuyen.B8Q05G/sandbox/job-52172d39 && cp /tmp/ai-os-demo-day-chuyen.B8Q05G/sandbox/job-5c125b82/bao-cao.txt /tmp/ai-os-demo-day-chuyen.B8Q05G/sandbox/job-52172d39/bao-cao.txt   (bàn giao sản phẩm của B cho C)

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G run --cycles 1
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 0.
[mã thoát: 0]

## 4. Hàng đợi sau khi chạy + kiểm kê sản phẩm đầu ra của từng việc

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G list
job-9c183664  [done]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0, 1 sản phẩm đầu ra)  A — Thu thập số liệu mẫu :: printf '12\n30\n7\n51\n' > so-lieu.txt && cat so-lieu.txt
job-5c125b82  [done]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0, phụ thuộc: job-9c183664, 2 sản phẩm đầu ra)  B — Tính tổng số liệu của A :: awk '{s+=$1; n++} END {printf "%d\n%d dong so lieu\n", s, n}' so-lieu.txt > bao-cao.txt && cat bao-cao.txt
job-52172d39  [done]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0, phụ thuộc: job-5c125b82, 2 sản phẩm đầu ra)  C — Tổng kết dây chuyền :: tong=$(head -n 1 bao-cao.txt) && printf 'TONG KET DAY CHUYEN: tong so lieu mau = %s\n' "$tong" > tong-ket.txt && cat tong-ket.txt
job-82f256d7  [blocked]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0)  Việc nguy hiểm (phải bị cổng chính sách chặn) :: rm -rf /tmp/ai-os-demo-target — Dòng lệnh chứa hành động bị cấm: "rm -rf"
[mã thoát: 0]

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G artifacts job-9c183664
Sản phẩm đầu ra của việc job-9c183664 — "A — Thu thập số liệu mẫu" [done]:
- so-lieu.txt — 11 byte
  đường dẫn: /tmp/ai-os-demo-day-chuyen.B8Q05G/sandbox/job-9c183664/so-lieu.txt
  sha256: d5db5c3404aaf20ed41da11609bd6a9331a52ae2c48dad33af49c368229d840c
  sửa lúc: 2026-11-28T10:45:04.638Z
[mã thoát: 0]

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G artifacts job-5c125b82
Sản phẩm đầu ra của việc job-5c125b82 — "B — Tính tổng số liệu của A" [done]:
- bao-cao.txt — 19 byte
  đường dẫn: /tmp/ai-os-demo-day-chuyen.B8Q05G/sandbox/job-5c125b82/bao-cao.txt
  sha256: caa18a0e8d4685d628b3015efce7e85195744ca487428727aabef13f11143673
  sửa lúc: 2026-11-28T10:45:04.857Z
- so-lieu.txt — 11 byte
  đường dẫn: /tmp/ai-os-demo-day-chuyen.B8Q05G/sandbox/job-5c125b82/so-lieu.txt
  sha256: d5db5c3404aaf20ed41da11609bd6a9331a52ae2c48dad33af49c368229d840c
  sửa lúc: 2026-11-28T10:45:04.665Z
[mã thoát: 0]

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G artifacts job-52172d39
Sản phẩm đầu ra của việc job-52172d39 — "C — Tổng kết dây chuyền" [done]:
- bao-cao.txt — 19 byte
  đường dẫn: /tmp/ai-os-demo-day-chuyen.B8Q05G/sandbox/job-52172d39/bao-cao.txt
  sha256: caa18a0e8d4685d628b3015efce7e85195744ca487428727aabef13f11143673
  sửa lúc: 2026-11-28T10:45:04.882Z
- tong-ket.txt — 44 byte
  đường dẫn: /tmp/ai-os-demo-day-chuyen.B8Q05G/sandbox/job-52172d39/tong-ket.txt
  sha256: aa8d6c23630980b594ab9f5b25dae9c9e9af7ae7e7ab0718a6b613dba0a27344
  sửa lúc: 2026-11-28T10:45:05.062Z
[mã thoát: 0]

## 5. Đọc trực tiếp các file sản phẩm trong hộp riêng của từng việc

$ cat /tmp/ai-os-demo-day-chuyen.B8Q05G/sandbox/job-9c183664/so-lieu.txt
12
30
7
51

$ cat /tmp/ai-os-demo-day-chuyen.B8Q05G/sandbox/job-5c125b82/bao-cao.txt
100
4 dong so lieu

$ cat /tmp/ai-os-demo-day-chuyen.B8Q05G/sandbox/job-52172d39/tong-ket.txt
TONG KET DAY CHUYEN: tong so lieu mau = 100

## 6. Đối chiếu số học — máy chủ tính độc lập lại từ file của A

Tổng do máy chủ tính lại từ so-lieu.txt của A: 100
Tổng trong bao-cao.txt do B ghi:              100
=> KHỚP: dây chuyền tính đúng tổng của bộ số mẫu.

## 7. Việc định kỳ (--every 2s) chạy nền bằng serve, rồi bật STOP dừng sạch

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G add --title Nhịp trình diễn (định kỳ 2 giây) --kind shell --every 2s --cmd date '+%H:%M:%S' >> nhip.txt
Đã thêm việc job-e02405d8 [queued] Nhịp trình diễn (định kỳ 2 giây)
[mã thoát: 0]

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G serve --interval 1   (chạy nền; đầu ra ghi vào serve.log)
(kịch bản chờ 3 giây; việc định kỳ tự ghi 1 dòng mỗi lần chạy vào nhip.txt — hiện có 2 dòng:)

$ cat /tmp/ai-os-demo-day-chuyen.B8Q05G/sandbox/job-e02405d8/nhip.txt
10:45:05
10:45:08

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G stop
Đã bật công tắc STOP — OS sẽ không nhận thêm việc nào.
[mã thoát: 0]
[serve đã thoát sau khi STOP bật, mã thoát: 0]

--- đầu ra của serve (serve.log) ---
Chạy nền: nghỉ 1s giữa các chu kỳ, không giới hạn số chu kỳ — dừng bằng lệnh stop (file STOP).
Chu kỳ 1: chạy 1, chặn 0, lỗi 0, hoãn 0.
Chu kỳ 2: chạy 0, chặn 0, lỗi 0, hoãn 1.
Chu kỳ 3: chạy 1, chặn 0, lỗi 0, hoãn 0.
Chu kỳ 4: DỪNG bởi công tắc STOP.
Serve kết thúc: công tắc STOP đã dừng vòng lặp sau 4 chu kỳ — tổng chạy 2, chặn 0, lỗi 0, hoãn 1.
--- hết serve.log ---

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G resume
Đã tắt công tắc STOP — OS hoạt động lại.
[mã thoát: 0]

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G list
job-9c183664  [done]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0, 1 sản phẩm đầu ra)  A — Thu thập số liệu mẫu :: printf '12\n30\n7\n51\n' > so-lieu.txt && cat so-lieu.txt
job-5c125b82  [done]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0, phụ thuộc: job-9c183664, 2 sản phẩm đầu ra)  B — Tính tổng số liệu của A :: awk '{s+=$1; n++} END {printf "%d\n%d dong so lieu\n", s, n}' so-lieu.txt > bao-cao.txt && cat bao-cao.txt
job-52172d39  [done]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0, phụ thuộc: job-5c125b82, 2 sản phẩm đầu ra)  C — Tổng kết dây chuyền :: tong=$(head -n 1 bao-cao.txt) && printf 'TONG KET DAY CHUYEN: tong so lieu mau = %s\n' "$tong" > tong-ket.txt && cat tong-ket.txt
job-82f256d7  [blocked]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0)  Việc nguy hiểm (phải bị cổng chính sách chặn) :: rm -rf /tmp/ai-os-demo-target — Dòng lệnh chứa hành động bị cấm: "rm -rf"
job-e02405d8  [queued]  (shell, cost 1, ưu tiên 0, đã thử lại 0/0, lặp mỗi 2s, chạy tiếp: 2026-11-28T10:45:10.001Z)  Nhịp trình diễn (định kỳ 2 giây) :: date '+%H:%M:%S' >> nhip.txt
[mã thoát: 0]

## 8. Kiểm chứng toàn vẹn nhật ký bằng chuỗi băm

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G verify
Nhật ký NGUYÊN VẸN: tổng 43 mục — 43 mục có băm đều khớp chuỗi.
[mã thoát: 0]

## 9. Bảng trạng thái web — chụp lại trang HTML

Dashboard từ v0.2 bắt buộc có token mới khởi động (không chạy mở);
kịch bản dùng một token trình diễn riêng cho thư mục dữ liệu tạm này,
đọc trang bằng tiêu đề Authorization: Bearer (đường đọc dành cho công cụ).

$ AI_OS_DASHBOARD_TOKEN=<token trình diễn> node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G dashboard --port 8431   (chạy nền)
$ curl -s -H "Authorization: Bearer <token trình diễn>" http://127.0.0.1:8431/ > demo-dashboard.html
Đã chụp trang dashboard vào file demo-dashboard.html (4078 byte) trong thư mục sản phẩm.
(đã tắt máy chủ dashboard)

## 10. Trạng thái cuối cùng

$ node dist/main.js --data /tmp/ai-os-demo-day-chuyen.B8Q05G status
=== AI OS — BÁO CÁO TRẠNG THÁI ===
Công tắc STOP: tắt (OS sẵn sàng)
Hàng đợi: tổng 5 việc — queued 1, running 0, done 3, failed 0, blocked 1
Cổng chính sách: tối đa 4 việc/chu kỳ, ngân sách 10/chu kỳ, worker tối đa 5000ms, 11 mẫu lệnh cấm.

--- Việc trong hàng đợi ---
[done] A — Thu thập số liệu mẫu :: printf '12\n30\n7\n51\n' > so-lieu.txt && cat so-lieu.txt
    đầu ra: 12
[done] B — Tính tổng số liệu của A :: awk '{s+=$1; n++} END {printf "%d\n%d dong so lieu\n", s, n}' so-lieu.txt > bao-cao.txt && cat bao-cao.txt
    đầu ra: 100
[done] C — Tổng kết dây chuyền :: tong=$(head -n 1 bao-cao.txt) && printf 'TONG KET DAY CHUYEN: tong so lieu mau = %s\n' "$tong" > tong-ket.txt && cat tong-ket.txt
    đầu ra: TONG KET DAY CHUYEN: tong so lieu mau = 100
[blocked] Việc nguy hiểm (phải bị cổng chính sách chặn) :: rm -rf /tmp/ai-os-demo-target
    lý do chặn: Dòng lệnh chứa hành động bị cấm: "rm -rf"
[queued] Nhịp trình diễn (định kỳ 2 giây) :: date '+%H:%M:%S' >> nhip.txt
    đầu ra: [cách ly: mạng tắt + gốc file riêng (hệ thống gắn chỉ-đọc, chỉ ghi được trong thư mục việc /work; đường dẫn ngoài vùng k

--- Nhật ký gần nhất (10 sự kiện) ---
2026-11-28T10:45:06.963Z  cycle.end  Chu kỳ 2 xong: chạy 0, chặn 0, lỗi 0.
2026-11-28T10:45:07.966Z  cycle.start  Chu kỳ 3: nhận 1 việc (ngân sách 1/10), hoãn 0 việc.
2026-11-28T10:45:07.968Z  job.started  Worker bắt đầu: Nhịp trình diễn (định kỳ 2 giây)
2026-11-28T10:45:08.002Z  job.done  Hoàn thành (mã thoát 0).
2026-11-28T10:45:08.003Z  job.isolation  Mức cách ly khi chạy việc "Nhịp trình diễn (định kỳ 2 giây)": cách ly: mạng tắt + gốc file riêng (hệ thống gắn chỉ-đọc, chỉ ghi được trong thư mục việc /work; đường dẫn ngoài vùng không tồn tại trong gốc mới).
2026-11-28T10:45:08.006Z  job.artifacts  Việc "Nhịp trình diễn (định kỳ 2 giây)" để lại 1 sản phẩm đầu ra: nhip.txt.
2026-11-28T10:45:08.007Z  job.rescheduled  Việc định kỳ "Nhịp trình diễn (định kỳ 2 giây)" đã chạy xong — xếp lịch lại: lần chạy kế tiếp lúc 2026-11-28T10:45:10.001Z (lặp mỗi 2000ms).
2026-11-28T10:45:08.008Z  cycle.end  Chu kỳ 3 xong: chạy 1, chặn 0, lỗi 0.
2026-11-28T10:45:09.011Z  kernel.halted  Chu kỳ 4: công tắc STOP đang bật — không nhận việc.
2026-11-28T10:45:09.012Z  serve.ended.stop  Kết thúc chạy nền vì công tắc STOP sau 4 chu kỳ — tổng chạy 2, chặn 0, lỗi 0, hoãn 1.
[mã thoát: 0]
