// Đọc file cấu hình JSON của OS (config.json trong thư mục dữ liệu).
// Ba trường hợp phải phân biệt RÕ, không được trộn:
// - File KHÔNG tồn tại → trả null: chuyện bình thường (chưa cấu hình),
//   điểm lắp ráp dùng cấu hình mặc định.
// - File tồn tại, JSON hợp lệ → trả nội dung đã parse.
// - File tồn tại nhưng HỎNG cú pháp → ném ConfigFileError nêu tên
//   file + thông điệp lỗi của bộ parse (có vị trí lỗi khi bộ parse
//   báo được). TUYỆT ĐỐI không nuốt lỗi rồi chạy mặc định âm thầm:
//   người chạy tưởng cấu hình của mình đang có hiệu lực trong khi OS
//   chạy mặc định là một dạng hỏng dữ liệu lặng lẽ.
import { readFile } from "node:fs/promises";

export class ConfigFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigFileError";
  }
}

export async function readConfigFile(path: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw new ConfigFileError(
      `File cấu hình ${path} bị HỎNG cú pháp JSON: ${
        err instanceof Error ? err.message : String(err)
      } — sửa file rồi chạy lại. OS KHÔNG chạy với cấu hình mặc định khi file cấu hình tồn tại mà hỏng.`,
    );
  }
}
