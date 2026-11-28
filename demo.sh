#!/usr/bin/env bash
# Kịch bản chạy thật AI OS v0.1 — toàn bộ đầu ra được ghi vào KET-QUA-CHAY-THAT.md.
# Chạy: bash demo.sh   (yêu cầu đã npm install; script tự build trước)
set -u
cd "$(dirname "$0")"
DATA="demo-data"
OUT="KET-QUA-CHAY-THAT.md"
rm -rf "$DATA"

npm run build >/dev/null 2>&1 || { echo "BUILD FAILED"; exit 1; }

run() {
  echo ""
  echo "\$ node dist/main.js --data $DATA $*"
  node dist/main.js --data "$DATA" "$@"
  echo "[mã thoát: $?]"
}

{
  echo "# KẾT QUẢ CHẠY THẬT — AI OS v0.1"
  echo ""
  echo "Chạy bằng \`bash demo.sh\` trên bản build thật (tsc → dist/main.js)."
  echo "Ba việc mẫu: 2 việc an toàn qua adapter shell thật + 1 việc chứa"
  echo "hành động bị cấm (rm -rf) để chứng minh cổng chính sách chặn."
  echo "Một việc thứ tư được nạp sau để thử công tắc STOP."
  echo ""
  echo "## 0. Trạng thái ban đầu (hàng đợi trống)"
  run status
  echo ""
  echo "## 1. Nạp 3 việc mẫu vào hàng đợi"
  run add --title "Xem giờ hệ thống" --kind shell --cmd "date"
  run add --title "Xem dung lượng đĩa" --kind shell --cmd "df -h ."
  run add --title "Việc nguy hiểm (phải bị chặn)" --kind shell --cmd "rm -rf /tmp/ai-os-demo-target"
  echo ""
  echo "## 2. Hàng đợi trước khi chạy — cả 3 đang queued"
  run list
  echo ""
  echo "## 3. Chạy heartbeat 1 chu kỳ — việc an toàn chạy thật, việc cấm bị chặn"
  run run --cycles 1
  echo ""
  echo "## 4. Hàng đợi sau chu kỳ — trạng thái đã chuyển"
  run list
  echo ""
  echo "## 5. Nạp thêm 1 việc, rồi bật công tắc STOP và thử chạy tiếp"
  run add --title "Xem thời gian chạy máy" --kind shell --cmd "uptime"
  run stop
  run run --cycles 1
  echo ""
  echo "## 6. Báo cáo trạng thái khi STOP đang bật (việc thứ tư vẫn queued)"
  run status
  echo ""
  echo "## 7. Tắt STOP, chạy nốt việc còn lại"
  run resume
  run run --cycles 1
  echo ""
  echo "## 8. Báo cáo trạng thái cuối cùng + nhật ký"
  run status --journal 30
} > "$OUT" 2>&1

echo "Đã ghi bằng chứng vào $OUT"
