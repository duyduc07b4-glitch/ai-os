// Nguồn phiên bản DUY NHẤT của gói (cải tiến 36): trường
// "version" trong package.json của chính gói, đọc lúc chạy.
// Không chép cứng chuỗi phiên bản ở bất kỳ đâu khác trong mã —
// số in ra vì thế không bao giờ lệch với gói đã đóng gói; mỗi
// lần phát hành chỉ sửa đúng một chỗ là package.json.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

let cachedVersion: string | null = null;

/**
 * Đọc phiên bản từ package.json của gói. Đường dẫn tính theo vị
 * trí của CHÍNH module này: src/ui/version.ts (khi chạy test/dev)
 * và dist/ui/version.js (sau khi đóng gói) đều nằm HAI cấp dưới
 * thư mục gốc của gói — nơi package.json luôn ở, kể cả trong gói
 * đã xuất bản (npm luôn kèm package.json ở gốc gói, và trường
 * "files" của gói này luôn chứa dist/ cạnh nó). Một phép tính
 * đúng cho cả ba môi trường mà không cần bước sinh hằng số lúc
 * build (hằng số sinh lúc build sẽ lệch ngay khi ai đó chạy bản
 * chưa build lại, còn import JSON bị chặn bởi rootDir của bản
 * build — package.json nằm ngoài src/).
 */
export function packageVersion(): string {
  if (cachedVersion !== null) {
    return cachedVersion;
  }
  const packageJsonPath = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "package.json",
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  } catch (err) {
    throw new Error(
      `Không đọc được package.json của gói tại ${packageJsonPath} để lấy phiên bản: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  const version =
    typeof parsed === "object" && parsed !== null
      ? (parsed as { version?: unknown }).version
      : undefined;
  if (typeof version !== "string" || version.length === 0) {
    throw new Error(
      `package.json của gói tại ${packageJsonPath} không có trường "version" dạng chuỗi khác rỗng — không xác định được phiên bản.`,
    );
  }
  cachedVersion = version;
  return version;
}

/**
 * Dòng phiên bản in ra: ĐÚNG một dòng chứa chỉ số phiên bản —
 * thân thiện cho script (vd `ai-os --version` cho thẳng vào
 * $(...) không cần cắt gọt) và đủ rõ cho người ở ngữ cảnh lệnh.
 */
export function versionLine(): string {
  return `${packageVersion()}\n`;
}

/**
 * Nhận diện yêu cầu xem phiên bản: CHỈ ở vị trí đối số ĐẦU TIÊN
 * — "--version", "-v" hoặc lệnh con "version". "--version" xuất
 * hiện sau một lệnh con (vd `add --version`) là tham số của lệnh
 * con đó và giữ nguyên ngữ nghĩa hiện tại của nó, không bị chặn
 * ở đây.
 */
export function isVersionRequest(argv: string[]): boolean {
  const first = argv[0];
  return first === "--version" || first === "-v" || first === "version";
}
