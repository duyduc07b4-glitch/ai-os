// Kho BỘ NHỚ DỰ ÁN lưu bền bằng file JSONL chỉ-ghi-thêm
// (<thư mục dữ liệu>/memory/entries.jsonl) — cài đặt của cổng
// MemoryStore (domain/ports.ts, cải tiến 28).
//
// ĐỊNH DẠNG: JSONL — mỗi mục nhớ một dòng JSON {topic, content,
// source, at}. Chọn JSONL thay vì Markdown vì kho này là dữ liệu
// MÁY đọc/ghi là chính (nhân chọn mục để tiêm, trích xuất từ đầu
// ra) và nó khớp đúng kỷ luật của NHẬT KÝ (file JSONL append-only
// cùng thư mục dữ liệu): ghi thêm là một thao tác nối dòng +
// fsync, không đọc-sửa-ghi lại cả kho như file JSON nguyên tử
// của hàng đợi — kho chỉ lớn dần theo kiểu ghi thêm, đúng bản
// chất "nhật ký tri thức" của nó. KHÔNG mang chuỗi băm như nhật
// ký: đây là kho làm việc, không phải sổ kiểm toán; mọi lần ghi/
// bỏ mục đều đã được nhân ghi vào nhật ký có chuỗi băm (sự kiện
// job.memory.* / memory.added) để truy vết.
//
// CHỊU HỎNG — cùng kỷ luật FileJournal:
// - Sập đúng giữa lúc ghi thêm có thể để lại DÒNG CUỐI BỊ CỤT:
//   bộ đọc bỏ qua đoạn cụt và báo qua readWarning(); lần ghi
//   thêm kế tiếp cắt đoạn cụt đi trước khi ghi (như nhật ký).
// - Dòng hỏng Ở GIỮA file, hoặc dòng đọc được JSON nhưng sai
//   hình dạng mục nhớ, là lỗi NGHIÊM TRỌNG: ném
//   MemoryCorruptionError nêu số dòng — không bao giờ nuốt
//   thành "kho trống".
// - File chưa tồn tại = kho trống hợp lệ (chưa ai ghi gì).
//
// GHI XEN GIỮA NHIỀU TIẾN TRÌNH: bước cắt-đoạn-cụt + ghi-thêm
// được bọc trong KHOÁ thư mục dữ liệu (cổng DataLock, điểm lắp
// ráp truyền cùng một thể hiện khoá với nhân và nhật ký — tính
// lồng nhau của khoá xử lý việc nhân gọi kho trong lúc đang giữ
// khoá của chu kỳ). Không có khoá (test) thì ghi thẳng.
//
// XOÁ MỤC (cải tiến 32, cổng remove): ghi LẠI toàn bộ file trừ
// mục bị xoá, bằng bộ ghi NGUYÊN TỬ của OS (infra/atomicWrite —
// file tạm cùng thư mục + fsync + đổi tên + fsync thư mục, đúng
// kỷ luật của file hàng đợi): OS tắt giữa chừng thì người đọc
// thấy hoặc bản cũ nguyên vẹn hoặc bản mới nguyên vẹn, không
// bao giờ thấy file viết dở — tính chịu-hỏng của file JSONL
// được giữ, và định dạng không đổi (file sau xoá vẫn chỉ chứa
// dòng-mục thuần, tầng đọc không phải biết gì về việc xoá).
// KHÔNG dùng dòng "tombstone" đánh dấu đã xoá: nó thêm một
// dạng dòng thứ hai vào file khiến mọi bộ đọc phải gánh mãi,
// và một tombstone bị CỤT do ghi dở sẽ bị tầng đọc bỏ qua —
// mục đã xoá lặng lẽ sống lại. Dấu vết kiểm toán của việc xoá
// nằm ở NHẬT KÝ có chuỗi băm (sự kiện memory.removed do nhân
// ghi), không nằm trong file kho này.
import { mkdir, open, readFile, truncate } from "node:fs/promises";
import { dirname } from "node:path";
import { memoryEntryId } from "../domain/memory.js";
import type { DataLock, MemoryEntry, MemoryStore } from "../domain/ports.js";
import { writeFileAtomic } from "./atomicWrite.js";

/** Lỗi kho nhớ hỏng Ở GIỮA file — khác hẳn dòng cụt cuối do ghi dở. */
export class MemoryCorruptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryCorruptionError";
  }
}

interface TruncatedTail {
  lineNumber: number;
  preview: string;
}

interface ParsedMemory {
  entries: MemoryEntry[];
  truncatedTail: TruncatedTail | null;
  /** Số byte của phần file hợp lệ tính đến hết dòng tốt cuối cùng. */
  goodBytes: number;
}

function isMemoryEntry(value: unknown): value is MemoryEntry {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.topic === "string" &&
    typeof entry.content === "string" &&
    typeof entry.source === "string" &&
    typeof entry.at === "string"
  );
}

export class FileMemoryStore implements MemoryStore {
  /** Đoạn cụt cuối mà lần đọc/ghi gần nhất bắt gặp; null khi file sạch. */
  private lastTruncatedTail: TruncatedTail | null = null;

  constructor(
    private readonly filePath: string,
    private readonly lock: DataLock | null = null,
  ) {}

  /**
   * Cảnh báo dòng cụt của lần đọc gần nhất (cổng
   * MemoryStore.readWarning): khác null nghĩa là kho từng bị
   * ghi dở ở dòng cuối và đoạn cụt đã bị bỏ qua — các mục còn
   * lại vẫn nguyên vẹn.
   */
  readWarning(): string | null {
    if (!this.lastTruncatedTail) {
      return null;
    }
    return (
      `dòng ${this.lastTruncatedTail.lineNumber} (dòng cuối) của kho bộ nhớ bị CỤT do ghi dở ` +
      "— tiến trình bị tắt giữa lúc ghi thêm; đoạn cụt đã bị bỏ qua khi đọc, các mục còn lại vẫn nguyên vẹn. " +
      `Đoạn cụt bắt đầu: "${this.lastTruncatedTail.preview}…"`
    );
  }

  async list(): Promise<MemoryEntry[]> {
    const parsed = this.parseRaw(await this.readRaw());
    this.lastTruncatedTail = parsed.truncatedTail;
    return parsed.entries;
  }

  async append(entry: MemoryEntry): Promise<void> {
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
          `${needsSeparator ? "\n" : ""}${JSON.stringify(entry)}\n`,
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

  /**
   * Xoá (các) mục mang định danh `id` (cổng MemoryStore.remove,
   * cải tiến 32): đọc + tách file như list(), lọc bỏ mục khớp
   * định danh, rồi ghi lại phần còn lại bằng writeFileAtomic —
   * xem ghi chú ở đầu file về lý do chọn ghi-lại-nguyên-tử thay
   * vì tombstone. Không mục nào khớp → trả null và KHÔNG ghi
   * lại gì (file giữ nguyên từng byte). File có đoạn cụt cuối
   * do ghi dở: đoạn cụt vốn đã bị tầng đọc bỏ qua, và lần ghi
   * lại này dọn nó luôn (cảnh báo vẫn được lưu vào
   * lastTruncatedTail như ở append). Toàn bộ bước đọc-lọc-ghi
   * nằm trong khoá dữ liệu như append, nên một lần xoá không
   * bao giờ chen giữa hai lần ghi thêm của tiến trình khác.
   */
  async remove(id: string): Promise<MemoryEntry | null> {
    const run = async (): Promise<MemoryEntry | null> => {
      const parsed = this.parseRaw(await this.readRaw());
      this.lastTruncatedTail = parsed.truncatedTail;
      const removed = parsed.entries.filter(
        (entry) => memoryEntryId(entry) === id,
      );
      if (removed.length === 0) {
        return null;
      }
      const remaining = parsed.entries.filter(
        (entry) => memoryEntryId(entry) !== id,
      );
      const content = remaining
        .map((entry) => `${JSON.stringify(entry)}\n`)
        .join("");
      await writeFileAtomic(this.filePath, content);
      return removed[0] ?? null;
    };
    if (this.lock) {
      return this.lock.withLock(run);
    }
    return run();
  }

  /** Đọc thô file kho; chưa có file thì coi như rỗng. */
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
   * Tách nội dung thô thành các mục — quy tắc chịu hỏng như
   * FileJournal: chỉ đoạn CUỐI (file không kết thúc bằng xuống
   * dòng và đoạn đó không đọc được) mới là "dòng cụt do ghi dở";
   * mọi dòng hỏng khác — kể cả dòng parse được JSON nhưng sai
   * hình dạng mục nhớ — là hỏng giữa file và ném lỗi.
   */
  private parseRaw(raw: string): ParsedMemory {
    const entries: MemoryEntry[] = [];
    let truncatedTail: TruncatedTail | null = null;
    let goodBytes = 0;
    if (raw.length === 0) {
      return { entries, truncatedTail, goodBytes };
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
        throw new MemoryCorruptionError(
          `Dòng ${i + 1} của kho bộ nhớ ${this.filePath} không phải JSON hợp lệ — kho HỎNG Ở GIỮA file, ` +
            "đây là lỗi nghiêm trọng (không phải dòng cụt cuối do ghi dở). " +
            "OS dừng tại đây thay vì coi như kho trống. Kiểm tra/sửa file bằng tay rồi chạy lại; " +
            `đoạn hỏng bắt đầu: "${segment.slice(0, 80)}…"`,
        );
      }
      if (!isMemoryEntry(parsedJson)) {
        if (isLast && !terminated) {
          truncatedTail = {
            lineNumber: i + 1,
            preview: segment.slice(0, 80),
          };
          break;
        }
        throw new MemoryCorruptionError(
          `Dòng ${i + 1} của kho bộ nhớ ${this.filePath} không phải một mục nhớ hợp lệ (cần object có topic/content/source/at đều là chuỗi) — kho HỎNG Ở GIỮA file. ` +
            "OS dừng tại đây thay vì coi như kho trống. Kiểm tra/sửa file bằng tay rồi chạy lại; " +
            `đoạn hỏng bắt đầu: "${segment.slice(0, 80)}…"`,
        );
      }
      entries.push(parsedJson);
      goodBytes += Buffer.byteLength(segment, "utf8") + (isLast ? 0 : 1);
    }
    return { entries, truncatedTail, goodBytes };
  }
}
