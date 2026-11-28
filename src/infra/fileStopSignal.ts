// Công tắc dừng khẩn cấp: một file tên STOP trong thư mục dữ liệu.
// File tồn tại = OS dừng nhận việc ngay từ chu kỳ kế tiếp (và việc đang
// chạy dở không bị giết giữa chừng — nhân chỉ ngừng nhận việc mới).
// Xoá file = OS hoạt động lại. Đơn giản đến mức chủ nào cũng kiểm chứng được.
import { access, rm, writeFile } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { StopSignal } from "../domain/ports.js";

export class FileStopSignal implements StopSignal {
  constructor(private readonly stopPath: string) {}

  async isStopped(): Promise<boolean> {
    try {
      await access(this.stopPath);
      return true;
    } catch {
      return false;
    }
  }

  async engage(atIso: string): Promise<void> {
    await mkdir(dirname(this.stopPath), { recursive: true });
    await writeFile(this.stopPath, `STOP engaged at ${atIso}\n`, "utf8");
  }

  async release(): Promise<void> {
    await rm(this.stopPath, { force: true });
  }
}
