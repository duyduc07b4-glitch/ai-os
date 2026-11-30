// Bộ XUẤT VẾT qua HTTP kiểu OTLP — cài đặt của cổng
// TraceExporter (domain/ports.ts, cải tiến 38): mỗi span đã
// ghi vào file vết được POST tới một collector OTLP
// (Jaeger / Grafana Tempo / OpenTelemetry Collector...) ở
// định dạng OTLP/JSON do bộ dựng thuần buildOtlpTracePayload
// (domain/tracing.ts) sinh ra.
//
// KỶ LUẬT:
// - MỘT lần thử cho mỗi span, KHÔNG thử lại âm thầm: hỏng là
//   ném lỗi ngay, nhân nuốt thành sự kiện
//   job.trace.export_failed và đi tiếp. Collector chết không
//   bao giờ được phép ghim hay làm hỏng lần chạy của việc.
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
import { buildOtlpTracePayload } from "../domain/tracing.js";
import type { TraceExporter, TraceSpan } from "../domain/ports.js";
import { schedule } from "./scheduler.js";

export class HttpTraceExporter implements TraceExporter {
  constructor(
    private readonly url: string,
    private readonly timeoutMs: number,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {}

  async exportSpan(span: TraceSpan): Promise<void> {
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
        body: JSON.stringify(buildOtlpTracePayload(span)),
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
