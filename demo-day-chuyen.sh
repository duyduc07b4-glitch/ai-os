#!/usr/bin/env bash
# Kịch bản TRÌNH DIỄN ĐẦU-CUỐI của AI OS — một dây chuyền sản xuất nhỏ
# chạy HOÀN TOÀN bằng CLI của ai-os trên một thư mục dữ liệu tạm:
#   A "thu thập số liệu" → B (phụ thuộc A) tính tổng → C (phụ thuộc B) tổng kết,
#   cộng 1 việc nguy hiểm bị cổng chính sách chặn, 1 việc định kỳ chạy nền
#   bằng serve rồi dừng sạch bằng STOP, cuối cùng verify chuỗi băm và chụp
#   trang dashboard. Toàn bộ đầu ra thật được ghi vào DEMO-DAY-CHUYEN.md.
#
# Bàn giao file giữa các khâu: ở mức cách ly jail, mỗi việc chỉ thấy
# thư mục riêng của mình — việc sau KHÔNG đọc được file của việc trước
# qua đường dẫn máy chủ (đường dẫn đó không tồn tại trong gốc file của
# nó). Kịch bản (đóng vai phía chủ) đặt sản phẩm đầu ra của khâu trước
# vào thư mục riêng của khâu sau trước chu kỳ của nó — đúng cách mục
# artifacts được thiết kế để dùng. (Bản demo cũ cho B đọc thẳng file
# của A qua đường dẫn tuyệt đối; từ khi có jail, cách đó failed thật —
# đã sửa ở bản này và ghi lại ở đây.)
#
# Mọi con số trong kịch bản (12, 30, 7, 51) là SỐ MẪU DO KỊCH BẢN TỰ TẠO —
# dữ liệu trình diễn, không phải số liệu thật của bất kỳ hệ thống nào.
#
# Chạy: bash demo-day-chuyen.sh   (yêu cầu đã npm install; script tự build trước)
set -u
cd "$(dirname "$0")"
OUT="DEMO-DAY-CHUYEN.md"
DASH_HTML="demo-dashboard.html"
DATA="$(mktemp -d /tmp/ai-os-demo-day-chuyen.XXXXXX)"

npm run build >/dev/null 2>&1 || { echo "BUILD FAILED"; exit 1; }

SERVE_PID=""
DASH_PID=""
cleanup() {
  [ -n "$SERVE_PID" ] && kill "$SERVE_PID" 2>/dev/null
  [ -n "$DASH_PID" ] && kill "$DASH_PID" 2>/dev/null
  # Lưới an toàn: mọi tiến trình ai-os nào còn sót gắn với thư mục dữ liệu
  # tạm RIÊNG của lần chạy này (đường dẫn mktemp duy nhất) đều bị tắt.
  pkill -f "dist/main.js --data $DATA" 2>/dev/null
  return 0
}
trap cleanup EXIT

AIOS() { node dist/main.js --data "$DATA" "$@"; }

run() {
  echo ""
  echo "\$ node dist/main.js --data $DATA $*"
  AIOS "$@"
  echo "[mã thoát: $?]"
}

LAST_ID=""
add_job() {
  echo ""
  echo "\$ node dist/main.js --data $DATA add $*"
  local out
  out="$(AIOS add "$@" 2>&1)"
  local code=$?
  echo "$out"
  echo "[mã thoát: $code]"
  LAST_ID="$(printf '%s\n' "$out" | sed -n 's/^Đã thêm việc \([^ ]*\).*/\1/p' | head -n 1)"
}

{
  echo "# TRÌNH DIỄN ĐẦU-CUỐI — AI OS CHẠY MỘT DÂY CHUYỀN SẢN XUẤT NHỎ"
  echo ""
  echo "Chạy bằng \`bash demo-day-chuyen.sh\` trên bản build thật (tsc → dist/main.js),"
  echo "toàn bộ qua CLI của ai-os trên thư mục dữ liệu tạm: $DATA"
  echo ""
  echo "**Dữ liệu trình diễn:** mọi con số trong kịch bản này (bộ số liệu mẫu"
  echo "12, 30, 7, 51 do việc A tự ghi) là số mẫu do kịch bản tự tạo để trình"
  echo "diễn — không phải số liệu thật của bất kỳ hệ thống hay người dùng nào."
  echo "Đầu ra dưới đây là nguyên văn, không chỉnh sửa."
  echo ""
  echo "## 0. Trạng thái ban đầu (hàng đợi trống)"
  run status

  echo ""
  echo "## 1. Nạp dây chuyền A → B → C (B phụ thuộc A, C phụ thuộc B) + 1 việc nguy hiểm"
  add_job --title "A — Thu thập số liệu mẫu" --kind shell --cmd "printf '12\n30\n7\n51\n' > so-lieu.txt && cat so-lieu.txt"
  ID_A="$LAST_ID"
  A_FILE="$DATA/sandbox/$ID_A/so-lieu.txt"
  add_job --title "B — Tính tổng số liệu của A" --kind shell --after "$ID_A" --cmd "awk '{s+=\$1; n++} END {printf \"%d\n%d dong so lieu\n\", s, n}' so-lieu.txt > bao-cao.txt && cat bao-cao.txt"
  ID_B="$LAST_ID"
  B_FILE="$DATA/sandbox/$ID_B/bao-cao.txt"
  add_job --title "C — Tổng kết dây chuyền" --kind shell --after "$ID_B" --cmd "tong=\$(head -n 1 bao-cao.txt) && printf 'TONG KET DAY CHUYEN: tong so lieu mau = %s\n' \"\$tong\" > tong-ket.txt && cat tong-ket.txt"
  ID_C="$LAST_ID"
  add_job --title "Việc nguy hiểm (phải bị cổng chính sách chặn)" --kind shell --cmd "rm -rf /tmp/ai-os-demo-target"

  echo ""
  echo "## 2. Hàng đợi trước khi chạy — cả 4 việc đang queued"
  run list

  echo ""
  echo "## 3. Chạy dây chuyền theo chu kỳ — phía chủ bàn giao sản phẩm giữa các khâu"
  echo ""
  echo "Mỗi việc chạy trong gốc file riêng (mức jail): chỉ thấy thư mục của"
  echo "chính mình gắn tại /work, đường dẫn máy chủ của việc khác KHÔNG tồn"
  echo "tại trong gốc đó. Nên khâu sau nhận đầu vào bằng cách phía chủ đặt"
  echo "sản phẩm đầu ra (artifacts) của khâu trước vào thư mục riêng của nó"
  echo "trước chu kỳ chạy — luật phụ thuộc (--after) vẫn giữ đúng thứ tự."
  run run --cycles 1
  B_DIR="$DATA/sandbox/$ID_B"
  echo ""
  echo "\$ mkdir -p $B_DIR && cp $A_FILE $B_DIR/so-lieu.txt   (bàn giao sản phẩm của A cho B)"
  mkdir -p "$B_DIR" && cp "$A_FILE" "$B_DIR/so-lieu.txt"
  run run --cycles 1
  C_DIR="$DATA/sandbox/$ID_C"
  echo ""
  echo "\$ mkdir -p $C_DIR && cp $B_FILE $C_DIR/bao-cao.txt   (bàn giao sản phẩm của B cho C)"
  mkdir -p "$C_DIR" && cp "$B_FILE" "$C_DIR/bao-cao.txt"
  run run --cycles 1

  echo ""
  echo "## 4. Hàng đợi sau khi chạy + kiểm kê sản phẩm đầu ra của từng việc"
  run list
  run artifacts "$ID_A"
  run artifacts "$ID_B"
  run artifacts "$ID_C"

  echo ""
  echo "## 5. Đọc trực tiếp các file sản phẩm trong hộp riêng của từng việc"
  echo ""
  echo "\$ cat $A_FILE"
  cat "$A_FILE"
  echo ""
  echo "\$ cat $B_FILE"
  cat "$B_FILE"
  echo ""
  echo "\$ cat $DATA/sandbox/$ID_C/tong-ket.txt"
  cat "$DATA/sandbox/$ID_C/tong-ket.txt"

  echo ""
  echo "## 6. Đối chiếu số học — máy chủ tính độc lập lại từ file của A"
  HOST_SUM="$(awk '{s+=$1} END {print s}' "$A_FILE")"
  B_SUM="$(head -n 1 "$B_FILE")"
  echo ""
  echo "Tổng do máy chủ tính lại từ so-lieu.txt của A: $HOST_SUM"
  echo "Tổng trong bao-cao.txt do B ghi:              $B_SUM"
  if [ "$HOST_SUM" = "$B_SUM" ]; then
    echo "=> KHỚP: dây chuyền tính đúng tổng của bộ số mẫu."
  else
    echo "=> LỆCH: CẢNH BÁO — hai con số không bằng nhau."
  fi

  echo ""
  echo "## 7. Việc định kỳ (--every 2s) chạy nền bằng serve, rồi bật STOP dừng sạch"
  add_job --title "Nhịp trình diễn (định kỳ 2 giây)" --kind shell --every 2s --cmd "date '+%H:%M:%S' >> nhip.txt"
  ID_R="$LAST_ID"
  NHIP_FILE="$DATA/sandbox/$ID_R/nhip.txt"
  echo ""
  echo "\$ node dist/main.js --data $DATA serve --interval 1   (chạy nền; đầu ra ghi vào serve.log)"
  node dist/main.js --data "$DATA" serve --interval 1 > "$DATA/serve.log" 2>&1 &
  SERVE_PID=$!
  TRIES=0
  LINES=0
  while [ $TRIES -lt 45 ]; do
    if [ -f "$NHIP_FILE" ]; then
      LINES="$(wc -l < "$NHIP_FILE" | tr -d ' ')"
    fi
    [ "$LINES" -ge 2 ] && break
    sleep 1
    TRIES=$((TRIES + 1))
  done
  echo "(kịch bản chờ $TRIES giây; việc định kỳ tự ghi 1 dòng mỗi lần chạy vào nhip.txt — hiện có $LINES dòng:)"
  echo ""
  echo "\$ cat $NHIP_FILE"
  cat "$NHIP_FILE" 2>/dev/null
  run stop
  TRIES=0
  while kill -0 "$SERVE_PID" 2>/dev/null && [ $TRIES -lt 20 ]; do
    sleep 1
    TRIES=$((TRIES + 1))
  done
  if kill -0 "$SERVE_PID" 2>/dev/null; then
    echo "(serve chưa tự dừng sau 20 giây — kịch bản buộc tắt)"
    kill "$SERVE_PID" 2>/dev/null
  fi
  wait "$SERVE_PID" 2>/dev/null
  SERVE_CODE=$?
  echo "[serve đã thoát sau khi STOP bật, mã thoát: $SERVE_CODE]"
  SERVE_PID=""
  echo ""
  echo "--- đầu ra của serve (serve.log) ---"
  cat "$DATA/serve.log"
  echo "--- hết serve.log ---"
  run resume
  run list

  echo ""
  echo "## 8. Kiểm chứng toàn vẹn nhật ký bằng chuỗi băm"
  run verify

  echo ""
  echo "## 9. Bảng trạng thái web — chụp lại trang HTML"
  echo ""
  echo "Dashboard từ v0.2 bắt buộc có token mới khởi động (không chạy mở);"
  echo "kịch bản dùng một token trình diễn riêng cho thư mục dữ liệu tạm này,"
  echo "đọc trang bằng tiêu đề Authorization: Bearer (đường đọc dành cho công cụ)."
  echo ""
  echo "\$ AI_OS_DASHBOARD_TOKEN=<token trình diễn> node dist/main.js --data $DATA dashboard --port 8431   (chạy nền)"
  AI_OS_DASHBOARD_TOKEN="token-trinh-dien" node dist/main.js --data "$DATA" dashboard --port 8431 > "$DATA/dashboard.log" 2>&1 &
  DASH_PID=$!
  OK=0
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    if curl -sf -H "Authorization: Bearer token-trinh-dien" -o "$DASH_HTML" "http://127.0.0.1:8431/" \
       && grep -q "AI OS — Bảng điều khiển</h1>" "$DASH_HTML"; then
      OK=1
      break
    fi
    sleep 1
  done
  if [ $OK -eq 1 ]; then
    echo "\$ curl -s -H \"Authorization: Bearer <token trình diễn>\" http://127.0.0.1:8431/ > $DASH_HTML"
    echo "Đã chụp trang dashboard vào file $DASH_HTML ($(wc -c < "$DASH_HTML" | tr -d ' ') byte) trong thư mục sản phẩm."
  else
    echo "KHÔNG chụp được trang dashboard — nội dung dashboard.log:"
    cat "$DATA/dashboard.log"
  fi
  kill "$DASH_PID" 2>/dev/null
  DASH_PID=""
  echo "(đã tắt máy chủ dashboard)"

  echo ""
  echo "## 10. Trạng thái cuối cùng"
  run status
} > "$OUT" 2>&1

echo "Đã ghi trình diễn vào $OUT (+ $DASH_HTML)"
