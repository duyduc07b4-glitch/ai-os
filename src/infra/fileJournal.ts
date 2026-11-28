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
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  computeEntryHash,
  GENESIS_PREV_HASH,
} from "../domain/journalChain.js";
import type { Hasher, Journal, JournalEntry } from "../domain/ports.js";
import { Sha256Hasher } from "./sha256Hasher.js";

export class FileJournal implements Journal {
  constructor(
    private readonly filePath: string,
    private readonly hasher: Hasher = new Sha256Hasher(),
  ) {}

  /** Băm của mục cuối THẬT SỰ đang nằm trong file lúc này (đọc tươi mỗi lần). */
  private async currentLastHash(): Promise<string> {
    const entries = await this.all();
    const last = entries[entries.length - 1];
    return last?.hash ?? GENESIS_PREV_HASH;
  }

  async append(entry: JournalEntry): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const prevHash = await this.currentLastHash();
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
    await appendFile(this.filePath, `${JSON.stringify(stored)}\n`, "utf8");
  }

  async recent(limit: number): Promise<JournalEntry[]> {
    const entries = await this.all();
    return entries.slice(-limit);
  }

  async all(): Promise<JournalEntry[]> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      return raw
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as JournalEntry);
    } catch {
      return [];
    }
  }
}
