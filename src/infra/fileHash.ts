// Băm file dùng chung cho infra — module nhỏ không phụ thuộc ai để
// bộ kiểm kê sản phẩm đầu ra và bộ sổ sách worktree băm bằng ĐÚNG
// một cách, không băm hai kiểu và không tạo phụ thuộc vòng.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

/**
 * Băm SHA-256 một file bằng cách đọc theo luồng — bộ nhớ không
 * phình theo cỡ file, file lớn cỡ nào cũng băm được.
 */
export async function hashFileStreaming(path: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => {
      hash.update(chunk as Buffer);
    });
    stream.on("end", () => {
      resolve();
    });
    stream.on("error", reject);
  });
  return hash.digest("hex");
}
