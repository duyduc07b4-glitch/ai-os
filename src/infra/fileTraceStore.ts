// Kho FILE VẾT lưu bền bằng file JSONL chỉ-ghi-thêm
// (<thư mục dữ liệu>/traces.jsonl) — cài đặt của cổng TraceStore
// (domain/ports.ts, cải tiến 29). Mỗi span một dòng JSON theo
// hình dạng ở domain/tracing.ts.
//
// KỶ LUẬT FILE — cùng FileJournal/FileMemoryStore:
// - Ghi thêm là một thao tác nối dòng + fsync, bọc trong KHOÁ
//   thư mục dữ liệu khi điểm lắp ráp truyền khoá vào (nhân ghi
//   vết trong lúc đang giữ khoá của chu kỳ — tính lồng nhau của
//   khoá xử lý việc đó, như kho bộ nhớ).
// - Sập đúng giữa lúc ghi thêm có thể để lại DÒNG CUỐI BỊ CỤT:
//   bộ đọc bỏ qua đoạn cụt và báo qua readWarning(); lần ghi
//   thêm kế tiếp cắt đoạn cụt đi trước khi ghi.
// - Dòng hỏng Ở GIỮA file, hoặc dòng đọc được JSON nhưng sai
//   hình dạng span, là lỗi NGHIÊM TRỌNG: ném
//   TraceCorruptionError nêu số dòng — không bao giờ nuốt
//   thành "không có vết".
// - File chưa tồn tại = chưa có vết nào (hợp lệ — công tắc
//   tracing mặc định tắt nên đây là trạng thái thường gặp).
// KHÔNG mang chuỗi băm như nhật ký: file vết là dữ liệu quan
// trắc, không phải sổ kiểm toán (xem cổng TraceStore).
import { mkdir, open, readFile, truncate } from "node:fs/promises";
import { dirname } from "node:path";
import type { DataLock, TraceSpan, TraceStore } from "../domain/ports.js";

/** Lỗi file vết hỏng Ở GIỮA file — khác hẳn dòng cụt cuối do ghi dở. */
export class TraceCorruptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TraceCorruptionError";
  }
}

interface TruncatedTail {
  lineNumber: number;
  preview: string;
}

interface ParsedTraces {
  spans: TraceSpan[];
  truncatedTail: TruncatedTail | null;
  /** Số byte của phần file hợp lệ tính đến hết dòng tốt cuối cùng. */
  goodBytes: number;
}

function isTraceSpan(value: unknown): value is TraceSpan {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const span = value as Record<string, unknown>;
  if (
    typeof span.traceId !== "string" ||
    typeof span.spanId !== "string" ||
    typeof span.name !== "string" ||
    typeof span.startTimeUnixNano !== "string" ||
    typeof span.endTimeUnixNano !== "string"
  ) {
    return false;
  }
  if (
    span.parentSpanId !== undefined &&
    typeof span.parentSpanId !== "string"
  ) {
    return false;
  }
  if (
    typeof span.attributes !== "object" ||
    span.attributes === null ||
    Array.isArray(span.attributes)
  ) {
    return false;
  }
  for (const attributeValue of Object.values(
    span.attributes as Record<string, unknown>,
  )) {
    if (
      typeof attributeValue !== "string" &&
      typeof attributeValue !== "number" &&
      typeof attributeValue !== "boolean"
    ) {
      return false;
    }
  }
  if (typeof span.status !== "object" || span.status === null) {
    return false;
  }
  const code = (span.status as Record<string, unknown>).code;
  return code === "STATUS_CODE_OK" || code === "STATUS_CODE_ERROR";
}

export class FileTraceStore implements TraceStore {
  /** Đoạn cụt cuối mà lần đọc/ghi gần nhất bắt gặp; null khi file sạch. */
  private lastTruncatedTail: TruncatedTail | null = null;

  constructor(
    private readonly filePath: string,
    private readonly lock: DataLock | null = null,
  ) {}

  /**
   * Cảnh báo dòng cụt của lần đọc gần nhất (cổng
   * TraceStore.readWarning): khác null nghĩa là file vết từng
   * bị ghi dở ở dòng cuối và đoạn cụt đã bị bỏ qua — các span
   * còn lại vẫn nguyên vẹn.
   */
  readWarning(): string | null {
    if (!this.lastTruncatedTail) {
      return null;
    }
    return (
      `dòng ${this.lastTruncatedTail.lineNumber} (dòng cuối) của file vết bị CỤT do ghi dở ` +
      "— tiến trình bị tắt giữa lúc ghi thêm; đoạn cụt đã bị bỏ qua khi đọc, các span còn lại vẫn nguyên vẹn. " +
      `Đoạn cụt bắt đầu: "${this.lastTruncatedTail.preview}…"`
    );
  }

  async list(): Promise<TraceSpan[]> {
    const parsed = this.parseRaw(await this.readRaw());
    this.lastTruncatedTail = parsed.truncatedTail;
    return parsed.spans;
  }

  async append(span: TraceSpan): Promise<void> {
    const write = async (): Promise<void> => {
      await mkdir(dirname(this.filePath), { recursive: true });
      const raw = await this.readRaw();
      const parsed = this.parseRaw(raw);
      if (parsed.truncatedTail) {
        // Cắt đoạn cụt của lần ghi dở trước — không cắt thì dòng
        // mới dính liền vào đoạn cụt và biến nó thành dòng hỏng
        // nằm giữa file vĩnh viễn (như kỷ luật nhật ký).
        this.lastTruncatedTail = parsed.truncatedTail;
        await truncate(this.filePath, parsed.goodBytes);
      }
      const needsSeparator =
        raw.length > 0 && !raw.endsWith("\n") && !parsed.truncatedTail;
      const handle = await open(this.filePath, "a");
      try {
        await handle.writeFile(
          `${needsSeparator ? "\n" : ""}${JSON.stringify(span)}\n`,
          "utf8",
        );
        await handle.sync();
      } finally {
        await handle.close();
      }
    };
    if (this.lock) {
      await this.lock.withLock(write);
      return;
    }
    await write();
  }

  /** Đọc thô file vết; chưa có file thì coi như rỗng. */
  private async readRaw(): Promise<string> {
    try {
      return await readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return "";
      }
      throw err;
    }
  }

  /**
   * Tách nội dung thô thành các span — quy tắc chịu hỏng như
   * FileJournal/FileMemoryStore: chỉ đoạn CUỐI (file không kết
   * thúc bằng xuống dòng và đoạn đó không đọc được) mới là
   * "dòng cụt do ghi dở"; mọi dòng hỏng khác — kể cả dòng parse
   * được JSON nhưng sai hình dạng span — là hỏng giữa file và
   * ném lỗi.
   */
  private parseRaw(raw: string): ParsedTraces {
    const spans: TraceSpan[] = [];
    let truncatedTail: TruncatedTail | null = null;
    let goodBytes = 0;
    if (raw.length === 0) {
      return { spans, truncatedTail, goodBytes };
    }
    const terminated = raw.endsWith("\n");
    const segments = raw.split("\n");
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i] as string;
      const isLast = i === segments.length - 1;
      if (segment.trim().length === 0) {
        if (!isLast) {
          goodBytes += Buffer.byteLength(segment, "utf8") + 1;
        }
        continue;
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(segment);
      } catch {
        if (isLast && !terminated) {
          truncatedTail = {
            lineNumber: i + 1,
            preview: segment.slice(0, 80),
          };
          break;
        }
        throw new TraceCorruptionError(
          `Dòng ${i + 1} của file vết ${this.filePath} không phải JSON hợp lệ — file HỎNG Ở GIỮA, ` +
            "đây là lỗi nghiêm trọng (không phải dòng cụt cuối do ghi dở). " +
            "OS dừng tại đây thay vì coi như không có vết. Kiểm tra/sửa file bằng tay rồi chạy lại; " +
            `đoạn hỏng bắt đầu: "${segment.slice(0, 80)}…"`,
        );
      }
      if (!isTraceSpan(parsedJson)) {
        if (isLast && !terminated) {
          truncatedTail = {
            lineNumber: i + 1,
            preview: segment.slice(0, 80),
          };
          break;
        }
        throw new TraceCorruptionError(
          `Dòng ${i + 1} của file vết ${this.filePath} không phải một span hợp lệ (cần traceId/spanId/name/startTimeUnixNano/endTimeUnixNano dạng chuỗi, attributes dạng object giá trị nguyên thuỷ, status.code là STATUS_CODE_OK/ERROR) — file HỎNG Ở GIỮA. ` +
            "OS dừng tại đây thay vì coi như không có vết. Kiểm tra/sửa file bằng tay rồi chạy lại; " +
            `đoạn hỏng bắt đầu: "${segment.slice(0, 80)}…"`,
        );
      }
      spans.push(parsedJson);
      goodBytes += Buffer.byteLength(segment, "utf8") + (isLast ? 0 : 1);
    }
    return { spans, truncatedTail, goodBytes };
  }
}
