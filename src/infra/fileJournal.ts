// Nhật ký của OS: file JSONL chỉ-ghi-thêm (append-only).
// Mỗi sự kiện một dòng JSON; không có thao tác sửa hay xoá — đây là
// "hộp đen" để chủ nhà máy mở ra xem OS đã làm gì, lúc nào, kết quả sao.
//
// Toàn vẹn: khi ghi, mỗi mục được đóng thêm trường `hash` theo chuỗi băm
// (xem domain/journalChain.ts) — băm tính từ băm của mục cuối hiện có và
// nội dung mục mới. OS mở lại thì chuỗi nối tiếp từ mục cuối trong file,
// kể cả khi mục cuối là nhật ký cũ chưa có băm (khi đó chuỗi bắt đầu lại
// từ hằng số khởi nguyên, đúng như cách verify đọc).
//
// QUAN TRỌNG — ghi xen giữa nhiều tiến trình: trước mỗi lần ghi, mục cuối
// được đọc LẠI từ file, không dùng băm nhớ trong bộ nhớ của tiến trình.
// Chế độ serve chạy liên tục trong một tiến trình trong khi lệnh `add`
// chạy ở tiến trình khác vẫn ghi vào cùng nhật ký; nếu nối chuỗi theo
// băm nhớ cũ, mục của tiến trình kia bị "nhảy qua" và verify báo gãy
// chuỗi oan (đã gặp thật ở bản serve đầu tiên — xem KET-QUA-CHAY-THAT.md).
// Đọc-lại + ghi-thêm nay còn được BỌC TRONG KHOÁ thư mục dữ liệu (cổng
// DataLock, điểm lắp ráp truyền vào) để hai bước đó là nguyên tử giữa
// các tiến trình: không còn cửa sổ đua mà hai tiến trình cùng đọc một
// băm cuối rồi cùng nối chuỗi. Không có khoá (test) thì giữ hành vi cũ.
//
// ĐỘ BỀN + CHỊU HỎNG:
// - Mỗi lần ghi thêm đều fsync trước khi coi là xong: mục đã báo "đã
//   ghi" là phải còn sau mất điện.
// - Sập ĐÚNG GIỮA lúc ghi thêm vẫn có thể để lại DÒNG CUỐI BỊ CỤT
//   (nửa dòng JSON, không có ký tự xuống dòng kết thúc). Các bộ đọc
//   chịu được: bỏ qua đoạn cụt, và BÁO qua readWarning() là "dòng cụt
//   do ghi dở" — phân biệt rõ với "gãy chuỗi băm" (hai lỗi khác nhau:
//   cụt là mục cuối CHƯA TỪNG được ghi trọn, chuỗi của các mục còn
//   lại vẫn nguyên vẹn). Lần ghi thêm kế tiếp tự cắt đoạn cụt đó đi
//   trước khi ghi, để nó không thành dòng hỏng nằm giữa file mãi mãi.
// - Dòng hỏng ở GIỮA file (đã có dòng hợp lệ phía sau, hoặc chính nó
//   đã được kết thúc bằng xuống dòng mà vẫn không đọc được) là lỗi
//   NGHIÊM TRỌNG: bộ đọc ném JournalCorruptionError nêu số dòng —
//   không bao giờ nuốt thành "nhật ký trống" như trước.
import { mkdir, open, readFile, truncate } from "node:fs/promises";
import { dirname } from "node:path";
import {
  computeEntryHash,
  GENESIS_PREV_HASH,
} from "../domain/journalChain.js";
import type {
  DataLock,
  Hasher,
  Journal,
  JournalEntry,
} from "../domain/ports.js";
import { Sha256Hasher } from "./sha256Hasher.js";

/** Lỗi nhật ký hỏng Ở GIỮA file — khác hẳn dòng cụt cuối do ghi dở. */
export class JournalCorruptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JournalCorruptionError";
  }
}

interface TruncatedTail {
  /** Số dòng (đếm từ 1) của đoạn cụt trong file. */
  lineNumber: number;
  /** Ít ký tự đầu của đoạn cụt, để người chạy nhận diện. */
  preview: string;
}

interface ParsedJournal {
  entries: JournalEntry[];
  truncatedTail: TruncatedTail | null;
  /** Số byte của phần file hợp lệ tính đến hết dòng tốt cuối cùng (gồm cả ký tự xuống dòng của nó). */
  goodBytes: number;
}

export class FileJournal implements Journal {
  /** Đoạn cụt cuối mà lần đọc/ghi gần nhất bắt gặp; null khi file sạch. */
  private lastTruncatedTail: TruncatedTail | null = null;

  constructor(
    private readonly filePath: string,
    private readonly hasher: Hasher = new Sha256Hasher(),
    private readonly lock: DataLock | null = null,
  ) {}

  /**
   * Cảnh báo dòng cụt của lần đọc gần nhất (cổng Journal.readWarning):
   * khác null nghĩa là nhật ký từng bị ghi dở ở dòng cuối và đoạn cụt
   * đã bị bỏ qua — KHÔNG phải gãy chuỗi băm.
   */
  readWarning(): string | null {
    if (!this.lastTruncatedTail) {
      return null;
    }
    return (
      `dòng ${this.lastTruncatedTail.lineNumber} (dòng cuối) của nhật ký bị CỤT do ghi dở ` +
      "— tiến trình bị tắt giữa lúc ghi thêm; đoạn cụt đã bị bỏ qua khi đọc. " +
      "Đây KHÔNG phải gãy chuỗi băm: các mục còn lại vẫn nguyên vẹn. " +
      `Đoạn cụt bắt đầu: "${this.lastTruncatedTail.preview}…"`
    );
  }

  async append(entry: JournalEntry): Promise<void> {
    const write = async (): Promise<void> => {
      await mkdir(dirname(this.filePath), { recursive: true });
      const raw = await this.readRaw();
      const parsed = this.parseRaw(raw);
      if (parsed.truncatedTail) {
        // Cắt đoạn cụt của lần ghi dở trước: không cắt thì dòng mới
        // sẽ dính liền vào đoạn cụt và biến nó thành dòng hỏng nằm
        // giữa file vĩnh viễn. Đoạn cụt chưa từng là một mục trọn
        // vẹn (chưa ai đọc được nó, băm của nó chưa từng tồn tại)
        // nên loại bỏ nó là khôi phục đúng, không phải sửa nhật ký.
        this.lastTruncatedTail = parsed.truncatedTail;
        await truncate(this.filePath, parsed.goodBytes);
      }
      const last = parsed.entries[parsed.entries.length - 1];
      const prevHash = last?.hash ?? GENESIS_PREV_HASH;
      const hash = computeEntryHash(this.hasher, prevHash, entry);
      const stored: JournalEntry = {
        at: entry.at,
        event: entry.event,
        jobId: entry.jobId,
        message: entry.message,
        // Sổ công sức (nếu có) đi cùng vào file VÀ vào băm — computeEntryHash
        // ở trên đã tính trên đúng mục này (gồm metrics) qua canonicalEntryContent.
        ...(entry.metrics !== undefined ? { metrics: entry.metrics } : {}),
        hash,
      };
      // File kết thúc bằng một dòng hợp lệ nhưng THIẾU ký tự xuống
      // dòng (file viết tay, công cụ ngoài...): mở đầu bằng một dòng
      // trống để mục mới không dính vào dòng cũ.
      const needsSeparator =
        raw.length > 0 && !raw.endsWith("\n") && !parsed.truncatedTail;
      const handle = await open(this.filePath, "a");
      try {
        await handle.writeFile(
          `${needsSeparator ? "\n" : ""}${JSON.stringify(stored)}\n`,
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

  async recent(limit: number): Promise<JournalEntry[]> {
    const entries = await this.all();
    return entries.slice(-limit);
  }

  async all(): Promise<JournalEntry[]> {
    const parsed = this.parseRaw(await this.readRaw());
    this.lastTruncatedTail = parsed.truncatedTail;
    return parsed.entries;
  }

  /** Đọc thô file nhật ký; chưa có file thì coi như rỗng. */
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
   * Tách nội dung thô thành các mục. Quy tắc chịu hỏng (xem đầu file):
   * chỉ đoạn CUỐI — khi file không kết thúc bằng xuống dòng và đoạn
   * đó không parse được — mới là "dòng cụt do ghi dở" và được bỏ qua;
   * mọi dòng không parse được ở vị trí khác đều là hỏng giữa file và
   * ném lỗi. (Một dòng đã được kết thúc bằng xuống dòng mà vẫn hỏng
   * thì nó đã được ghi trọn — hỏng như vậy là hỏng dữ liệu thật,
   * không phải ghi dở.)
   */
  private parseRaw(raw: string): ParsedJournal {
    const entries: JournalEntry[] = [];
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
      try {
        entries.push(JSON.parse(segment) as JournalEntry);
        goodBytes +=
          Buffer.byteLength(segment, "utf8") + (isLast ? 0 : 1);
      } catch {
        if (isLast && !terminated) {
          truncatedTail = {
            lineNumber: i + 1,
            preview: segment.slice(0, 80),
          };
          break;
        }
        throw new JournalCorruptionError(
          `Dòng ${i + 1} của nhật ký ${this.filePath} không phải JSON hợp lệ — nhật ký HỎNG Ở GIỮA file, ` +
            "đây là lỗi nghiêm trọng (không phải dòng cụt cuối do ghi dở). " +
            "OS dừng tại đây thay vì coi như nhật ký trống. Kiểm tra/sửa file bằng tay rồi chạy lại; " +
            `đoạn hỏng bắt đầu: "${segment.slice(0, 80)}…"`,
        );
      }
    }
    return { entries, truncatedTail, goodBytes };
  }
}
