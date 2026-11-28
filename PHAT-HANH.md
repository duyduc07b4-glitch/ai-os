# PHÁT HÀNH ai-os — hồ sơ đóng gói thử (chưa publish)

> Mục mới nhất (v0.2.0) ở CUỐI file. Mục v0.1.0 dưới đây giữ làm lịch
> sử; v0.1.0 chưa từng publish nên ngày publish thật sẽ phát hành
> thẳng v0.2.0 (xem mục v0.2.0 ở cuối).

Chuẩn bị ngày 28/11/2026. Đây là bản đóng gói THỬ tại chỗ để kiểm chứng
gói phát hành dùng được; **chưa publish ở bất kỳ đâu** (không GitHub
Release, không npm). Việc đăng thật gom vào đợt đăng GitHub chung.

## Gói đã đóng

| Mục | Giá trị |
|---|---|
| File | `ai-os-0.1.0.tgz` (nằm trong thư mục sản phẩm) |
| Kích thước | 34.168 byte (~33,4 KiB) |
| Số file trong gói | 27 |
| SHA-1 (npm pack) | `06b3b94be3c121e170ff568fec483a3930a63440` |
| Nội dung | `dist/` đã build sẵn (23 file JS) + `package.json` + `README.md` + `CHANGELOG.md` + `RELEASE-NOTES-v0.1.0.md` + `LICENSE` — nhờ trường `files` trong package.json, gói không chứa src/test/coverage/node_modules |
| Phụ thuộc runtime | 0 (chỉ devDependencies phục vụ build/test) |
| Version | `package.json` = `0.1.0`; tiêu đề trợ giúp CLI in "AI OS v0.1" — nhất quán |

## Kiểm chứng đã chạy (kết quả thật)

1. **Build + kiểm tra trong thư mục sản phẩm:**
   `npm run build` → tsc sạch. `npm run check` → ESLint + typecheck +
   dependency-cruiser (37 modules, 0 vi phạm) + **92/92 test đạt**
   (8 file test).
2. **Đóng gói:** `npm pack` → `ai-os-0.1.0.tgz` như bảng trên;
   `tar -tzf` xác nhận đủ `dist/main.js` (có shebang `#!/usr/bin/env node`)
   và 4 file tài liệu.
3. **Cài vào thư mục sạch** `/tmp/ai-os-release-test`:
   `npm init -y` → `npm install <đường dẫn tarball>` → "added 1 package",
   bin `ai-os` xuất hiện trong `node_modules/.bin/`.
4. **Chạy từ bản cài** (data dir mới tinh):
   - `ai-os status` → hàng đợi trống, cổng chính sách hiện đúng thông số
     (tối đa 4 việc/chu kỳ, ngân sách 10, worker tối đa 5000ms, 11 mẫu cấm).
   - `ai-os add --title "Việc vô hại từ bản cài" --kind shell --cmd "echo xin-chao-tu-ai-os-ban-cai"` → việc vào `queued`.
   - `ai-os run --cycles 1` → "chạy 1, chặn 0, lỗi 0, hoãn 0".
   - `ai-os list` → việc ở trạng thái `[done]`.
   - `ai-os verify` → "Nhật ký NGUYÊN VẸN: tổng 6 mục — 6 mục có băm đều khớp chuỗi."

   → Gói phát hành cài và chạy được độc lập, không cần build lại,
   không cần mã nguồn.

## Nhất quán tài liệu đã sửa trong đợt này

- README: thêm mục **CLI reference** đối chiếu đủ 11 lệnh trong trợ giúp
  (`add/list/artifacts/run/serve/status/dashboard/verify/stop/resume/help`)
  kèm các tuỳ chọn `--after`, `--every`, `--priority`, `--retries`.
- README: sửa số test "33" → "92"; mục Status viết lại từ "v0.2" thành
  **v0.1.0 — first release** (serve, verify/chuỗi băm, dashboard, phụ
  thuộc, định kỳ, artifacts, cổng môi trường worker đã có thật — trước
  đây bị ghi nhầm là "roadmap"); roadmap còn lại: hộp cát mức OS thật,
  lịch kiểu cron, nhiều hàng đợi.
- README: cơ quan Báo cáo (organ 6) bổ sung dashboard + verify; bỏ nhãn
  "(v0.2)" ở mục Agent workers.
- Mới: `CHANGELOG.md` (toàn bộ tính năng + mục giới hạn đã biết trung
  thực) và `RELEASE-NOTES-v0.1.0.md` (bản dán GitHub Release: điểm nổi
  bật, cài/chạy nhanh theo đúng cách đã kiểm chứng ở mục 3–4 trên, giới hạn).

## Lưu ý cho ngày publish thật

- `package.json` đang có `"private": true` — GitHub Release (đính kèm
  tarball) không bị ảnh hưởng, nhưng **phải gỡ cờ này trước khi publish
  lên npm** (npm từ chối gói private).
- Tên gói trên npm là `ai-os` — cần kiểm tra lại tình trạng tên ở thời
  điểm publish; nếu đã bị chiếm thì đổi sang tên có scope
  (ví dụ `@duyduc07b4-glitch/ai-os`) và sửa mục cài đặt trong
  RELEASE-NOTES tương ứng.
- Sau khi publish: gắn tag `v0.1.0`, dán nội dung RELEASE-NOTES-v0.1.0.md
  vào GitHub Release và đính kèm `ai-os-0.1.0.tgz`.

---

# PHÁT HÀNH ai-os v0.2.0 — hồ sơ đóng gói (chưa publish)

Đóng gói ngày 28/11/2026. Như v0.1.0: đây là bản đóng gói tại chỗ để
kiểm chứng gói phát hành dùng được; **chưa publish ở bất kỳ đâu**
(không GitHub Release, không npm). v0.2.0 gồm toàn bộ v0.1.0 cộng:
cách ly namespace cho cả hai worker, cách ly hệ thống file mức jail,
lịch theo giờ tường (`--at`/`--daily`), bảng điều khiển web có xác
thực và điều khiển được.

## Gói đã đóng

| Mục | Giá trị |
|---|---|
| File | `ai-os-0.2.0.tgz` (nằm trong thư mục sản phẩm) |
| Kích thước | 63.172 byte (~61,7 KiB); giải nén 208,1 KiB |
| Số file trong gói | 29 |
| SHA-1 (npm pack) | `caee1b33f58c7e443653d32e55bbf0f585c3c7ba` |
| Nội dung | `dist/` đã build sẵn (24 file JS) + `package.json` + `README.md` + `CHANGELOG.md` + `RELEASE-NOTES-v0.2.0.md` + `LICENSE` — trường `files` trong package.json đã trỏ sang RELEASE-NOTES-v0.2.0.md; gói không chứa src/test/coverage/node_modules |
| Phụ thuộc runtime | 0 (chỉ devDependencies phục vụ build/test) |
| Version | `package.json` = `0.2.0`; tiêu đề trợ giúp CLI đã sửa "AI OS v0.1" → "AI OS v0.2" cho nhất quán (bản 0.1.0 ghi nhận tiêu đề in v0.1 là khớp 0.1.0) |

## Kiểm chứng đã chạy (kết quả thật)

1. **Build + kiểm tra trong thư mục sản phẩm:** `npm run check` →
   ESLint + typecheck + dependency-cruiser + **195/195 test đạt**
   (10 file test). Số test tăng 194 → 195 vì đợt này thêm 1 test hồi
   quy cho lỗi đường dẫn tương đối (mục 3 dưới đây); README,
   KIEN-TRUC và CHANGELOG đã cập nhật theo số 195.
2. **Đóng gói:** `npm pack` → `ai-os-0.2.0.tgz` như bảng trên;
   `tar -tzf` xác nhận đủ `dist/main.js` và 5 file tài liệu.
3. **Cài vào thư mục sạch** `/tmp/ai-os-v020-test` và **chạy bộ khói
   từ bản cài — lần đầu BẮT ĐƯỢC LỖI THẬT:** với `--data ./smoke-data`
   (đường tương đối), việc `echo` thường kết thúc `failed` (mã thoát
   31, `mount: …: mount point does not exist`) vì kế hoạch jail mang
   đường dẫn tương đối trong khi script dựng gốc chạy với cwd là thư
   mục việc. Đã sửa ở `src/infra/isolation.ts` (resolve thư mục việc
   thành tuyệt đối trước khi dựng kế hoạch) + test hồi quy, đóng gói
   lại (SHA-1 ở bảng trên là của gói ĐÃ sửa), chạy lại bộ khói:
   - `ai-os status` → hàng đợi trống, cổng chính sách hiện đúng thông số.
   - `ai-os add` việc thường → `run --cycles 1` → **[done]**, đầu ra
     nguyên văn `xin-chao-tu-ai-os-0.2.0` (chạy trong jail).
   - `ai-os add` việc `rm -rf …` → **[blocked]** bởi cổng chính sách.
   - `ai-os verify` → "Nhật ký NGUYÊN VẸN: tổng 9 mục — 9 mục có băm
     đều khớp chuỗi."
   Chi tiết lỗi + sửa ghi ở `KET-QUA-CHAY-THAT.md` (mục đóng gói v0.2.0).
4. **Demo đầu-cuối:** `bash demo-day-chuyen.sh` chạy lại trọn lượt —
   bản demo cũ lệch vì jail (B đọc file của A qua đường dẫn máy chủ,
   không tồn tại trong jail) nên đã sửa demo sang cơ chế bàn giao sản
   phẩm qua thư mục riêng giữa các chu kỳ + bước chụp dashboard dùng
   token. Kết quả lần chạy mới (toàn văn ở `DEMO-DAY-CHUYEN.md`):
   A/B/C đều done, đối chiếu số học KHỚP (100 = 100), serve dừng sạch
   bằng STOP (mã thoát 0), nhật ký nguyên vẹn 43/43, chụp được trang
   dashboard đã xác thực (4.078 byte).

## Các bước còn lại cho ngày publish thật

1. **Tạo repo GitHub** `duyduc07b4-glitch/ai-os` — đang chờ giới hạn
   tạo repo của GitHub nguội (đợt tạo hàng loạt ngày 28/11/2026 chạm
   trần tạm thời); tạo xong mới tải mã nguồn lên được. (Repo chưa tồn
   tại tại thời điểm đóng gói này — không tạo trong ca đóng gói.)
2. Tải lên toàn bộ thư mục sản phẩm (kèm `ai-os-0.2.0.tgz` nếu muốn
   lưu cùng repo; tarball vốn bị `*.tgz` trong .gitignore bỏ qua —
   quyết định lúc tải lên, hoặc chỉ đính kèm vào Release ở bước 4).
3. Gắn thẻ **`v0.2.0`**.
4. Tạo **GitHub Release** cho thẻ v0.2.0: dán nội dung
   `RELEASE-NOTES-v0.2.0.md`, đính kèm `ai-os-0.2.0.tgz`.
5. **npm: hiện CHƯA đăng.** `package.json` vẫn giữ `"private": true`
   — chỉ gỡ cờ này ngay trước khi publish lên npm (npm từ chối gói
   private); GitHub Release không bị ảnh hưởng bởi cờ này. Khi đó
   kiểm tra lại tên gói `ai-os` trên npm như lưu ý ở mục v0.1.0.
6. v0.1.0 không cần phát hành riêng nữa: Release đầu tiên trên GitHub
   là v0.2.0; `RELEASE-NOTES-v0.1.0.md` giữ trong repo làm lịch sử.
