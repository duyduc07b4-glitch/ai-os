// Công tắc dừng khẩn cấp: một file tên STOP trong thư mục dữ liệu.
// File tồn tại = OS dừng nhận việc ngay từ chu kỳ kế tiếp (và việc đang
// chạy dở không bị giết giữa chừng — nhân chỉ ngừng nhận việc mới).
// Xoá file = OS hoạt động lại. Đơn giản đến mức chủ nào cũng kiểm chứng được.
// Lúc bật, file được ghi qua bộ ghi nguyên tử (infra/atomicWrite.ts)
// như mọi file trạng thái khác — không có chuyện STOP nằm dở dang.
import { access, rm } from "node:fs/promises";
import type { StopSignal } from "../domain/ports.js";
import { writeFileAtomic } from "./atomicWrite.js";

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
    await writeFileAtomic(this.stopPath, `STOP engaged at ${atIso}\n`);
  }

  async release(): Promise<void> {
    await rm(this.stopPath, { force: true });
  }
}
