// Bộ kiểm kê SẢN PHẨM ĐẦU RA bằng file thật — cài đặt cổng
// ArtifactInventory của domain. Khi một việc chuyển sang "done", nhân gọi
// bộ này để liệt kê các file việc để lại trong thư mục riêng của nó
// (<gốc hộp cát>/<jobId>/ — cùng gốc và cùng quy ước tên thư mục với cổng
// môi trường worker, infra/workerEnvironment.ts).
//
// Luật kiểm kê:
// - Chỉ file ở TẦNG TRÊN CÙNG của thư mục riêng: thư mục con (và mọi thứ
//   trong nó) bị bỏ qua hẳn, không đệ quy.
// - Mỗi file được ghi: tên, đường dẫn đầy đủ, kích thước, thời điểm sửa.
// - Mã băm SHA-256 tính bằng cách ĐỌC THEO LUỒNG (createReadStream) —
//   không bao giờ nạp cả file vào bộ nhớ, file lớn cỡ nào cũng băm được.
// - File vượt ngưỡng băm (mặc định 100MB) thì KHÔNG băm: vẫn liệt kê kèm
//   cờ oversized để lớp hiển thị ghi chú "quá lớn" thay cho mã băm.
// - Thư mục riêng chưa tồn tại (việc không ghi file nào) → danh sách
//   rỗng, không lỗi: "không có sản phẩm" là một kết quả bình thường.
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { JobArtifact } from "../domain/job.js";
import type { ArtifactInventory } from "../domain/ports.js";
import { hashFileStreaming } from "./fileHash.js";
import { jobDirName } from "./jobDir.js";

// Xuất lại bộ băm dùng chung (định nghĩa ở infra/fileHash.ts) để
// các đường import cũ không phải đổi.
export { hashFileStreaming };

/** Ngưỡng băm mặc định: file lớn hơn 100MB chỉ được liệt kê, không băm. */
export const DEFAULT_MAX_HASH_BYTES = 100 * 1024 * 1024;

export class FileArtifactInventory implements ArtifactInventory {
  constructor(
    private readonly sandboxRoot: string,
    private readonly maxHashBytes: number = DEFAULT_MAX_HASH_BYTES,
  ) {}

  async inventory(jobId: string): Promise<JobArtifact[]> {
    const dir = join(this.sandboxRoot, jobDirName(jobId));
    let names: string[];
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      // Chỉ file thường ở tầng trên cùng; thư mục con bị bỏ qua hẳn.
      names = entries.filter((entry) => entry.isFile()).map((e) => e.name);
    } catch {
      // Thư mục riêng chưa có = việc không để lại file nào.
      return [];
    }
    const artifacts: JobArtifact[] = [];
    for (const name of names.sort()) {
      const path = join(dir, name);
      const info = await stat(path);
      const oversized = info.size > this.maxHashBytes;
      artifacts.push({
        name,
        path,
        sizeBytes: info.size,
        sha256: oversized ? null : await hashFileStreaming(path),
        modifiedAt: info.mtime.toISOString(),
        oversized,
      });
    }
    return artifacts;
  }
}
