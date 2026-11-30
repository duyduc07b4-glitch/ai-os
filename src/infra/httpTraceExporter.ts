// Bộ XUẤT VẾT qua HTTP kiểu OTLP — cài đặt của cổng
// TraceExporter (domain/ports.ts, cải tiến 38; gom lô ở cải
// tiến 42): các span của MỘT lần chạy việc được POST tới một
// collector OTLP (Jaeger / Grafana Tempo / OpenTelemetry
// Collector...) trong MỘT payload OTLP/JSON duy nhất do bộ
// dựng thuần buildOtlpTracePayloadForSpans (domain/tracing.ts)
// sinh ra — một resourceSpans chứa mọi span của lần chạy,
// thay vì mỗi span một POST như bản đầu của cải tiến 38.
// Điểm gom là phạm vi lần chạy và lần POST diễn ra đồng bộ
// trong quá trình chạy việc: không hàng đợi nền, không hẹn
// giờ xả lô — tiến trình lệnh-một-lần thoát không mất span.
//
// KỶ LUẬT:
// - MỘT lần thử cho cả lô, KHÔNG thử lại âm thầm: hỏng là
//   ném lỗi ngay, nhân nuốt thành sự kiện
//   job.trace.export_failed và đi tiếp. Collector chết không
//   bao giờ được phép ghim hay làm hỏng lần chạy của việc.
// - Lô rỗng = không-làm-gì: trả về ngay, không mở request
//   nào (nhân không bao giờ gọi với lô rỗng — đây là lớp
//   phòng thủ của hợp đồng cổng).
// - Trần chờ timeoutMs thi hành bằng AbortController: hẹn
//   huỷ qua schedule() (nơi duy nhất dự án được phép hẹn giờ
//   — xem infra/scheduler.ts); quá trần thì lần POST bị huỷ
//   và tính là một lần xuất hỏng, thông điệp lỗi nói rõ là
//   quá thời gian chờ (phân biệt với collector từ chối bằng
//   mã HTTP). Cờ `settled` chặn lần huỷ đến muộn chạm vào một
//   lần POST đã xong. Đánh đổi đã biết: schedule() không có
//   tay cầm huỷ hẹn, nên một lần xuất thành công vẫn để lại
//   một hẹn giờ vô hại chạy hết timeoutMs rồi tự tắt — tiến
//   trình sống lâu (serve) không hề hấn gì; lệnh chạy-một-
//   chu-kỳ có bật xuất vết có thể thoát chậm tối đa timeoutMs.
// - Mã HTTP ngoài 2xx = collector từ chối → ném lỗi mang mã
//   trạng thái. Thân phản hồi không được đọc làm dữ kiện (chỉ
//   huỷ để nhả socket) — collector trả gì trong thân không
//   đổi ngữ nghĩa thành công/thất bại.
// - fetch được tiêm qua constructor (mặc định fetch toàn cục
//   của Node) để test thay bằng server giả cục bộ hoặc bộ giả
//   lập mà không chạm mạng thật.
import { buildOtlpTracePayloadForSpans } from "../domain/tracing.js";
import type { TraceExporter, TraceSpan } from "../domain/ports.js";
import { schedule } from "./scheduler.js";

export class HttpTraceExporter implements TraceExporter {
  constructor(
    private readonly url: string,
    private readonly timeoutMs: number,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {}

  async exportSpans(spans: TraceSpan[]): Promise<void> {
    if (spans.length === 0) {
      return;
    }
    const controller = new AbortController();
    let settled = false;
    schedule(() => {
      if (!settled) {
        controller.abort();
      }
    }, this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildOtlpTracePayloadForSpans(spans)),
        signal: controller.signal,
      });
      settled = true;
      // Không đọc thân phản hồi làm dữ kiện — chỉ huỷ để nhả
      // kết nối về bể chứa của fetch.
      try {
        await response.body?.cancel();
      } catch {
        // Huỷ thân lỗi không đổi kết cục của lần xuất.
      }
      if (response.status < 200 || response.status >= 300) {
        throw new Error(
          `collector OTLP từ chối với mã HTTP ${response.status}`,
        );
      }
    } catch (err) {
      settled = true;
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(
          `quá thời gian chờ ${this.timeoutMs}ms khi POST vết tới collector OTLP`,
        );
      }
      throw err;
    }
  }
}
