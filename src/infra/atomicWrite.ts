// GHI FILE NGUYÊN TỬ + BỀN (atomic + durable) cho các file trạng thái
// của OS (hàng đợi, STOP...). Công thức:
//   1) ghi nội dung vào file TẠM cùng thư mục — tên tạm có PID + mã
//      ngẫu nhiên nên hai tiến trình ghi đồng thời không dẫm file tạm
//      của nhau;
//   2) fsync file tạm: nội dung phải xuống đĩa thật TRƯỚC khi đổi tên,
//      không thì mất điện ngay sau đổi tên vẫn có thể thấy file rỗng;
//   3) đổi tên (rename) file tạm thành file chính: thao tác nguyên tử
//      trên cùng hệ file — người đọc chỉ bao giờ thấy bản cũ nguyên
//      vẹn hoặc bản mới nguyên vẹn, không bao giờ thấy bản viết dở;
//   4) fsync thư mục chứa: chính thao tác đổi tên cũng phải bền qua
//      mất điện (một số hệ file không hỗ trợ fsync thư mục — bước này
//      cố hết sức, lỗi ở đây không làm hỏng ba bước trên nên bỏ qua).
// Nhờ vậy OS bị tắt/mất điện ở bất kỳ điểm nào giữa chừng cũng không
// để lại file viết dở ở đường dẫn chính.
import { randomUUID } from "node:crypto";
import { mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

export async function writeFileAtomic(
  filePath: string,
  content: string,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  let handle: FileHandle | undefined;
  try {
    handle = await open(tmpPath, "w");
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tmpPath, filePath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
  try {
    const dirHandle = await open(dir, "r");
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // Hệ file không hỗ trợ fsync thư mục — ba bước trên vẫn bảo đảm
    // tính nguyên tử; chỉ thiếu một lớp bền qua mất điện ở mức thư mục.
  }
}
