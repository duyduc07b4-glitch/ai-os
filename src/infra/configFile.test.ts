// Test bộ đọc file cấu hình (readConfigFile) — cải tiến lõi 20.
// Ba trường hợp phải phân biệt rõ: không có file (bình thường, trả
// null để dùng mặc định), file hợp lệ (trả nội dung), file HỎNG cú
// pháp (ném ConfigFileError nêu tên file — tuyệt đối không nuốt lỗi
// thành mặc định âm thầm như trước).
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigFileError, readConfigFile } from "./configFile.js";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "ai-os-config-test-"));
}

describe("readConfigFile — đọc config.json phân biệt ba trường hợp", () => {
  it("chưa có file thì trả null (không lỗi) — điểm lắp ráp dùng mặc định", async () => {
    const dir = await tempDir();
    await expect(
      readConfigFile(join(dir, "config.json")),
    ).resolves.toBeNull();
  });

  it("file hợp lệ thì trả đúng nội dung đã parse", async () => {
    const dir = await tempDir();
    const path = join(dir, "config.json");
    await writeFile(
      path,
      JSON.stringify({ maxJobsPerCycle: 3, dashboardToken: "abc" }),
      "utf8",
    );
    await expect(readConfigFile(path)).resolves.toEqual({
      maxJobsPerCycle: 3,
      dashboardToken: "abc",
    });
  });

  it("file HỎNG cú pháp thì ném ConfigFileError nêu tên file + lỗi parse — không nuốt thành mặc định", async () => {
    const dir = await tempDir();
    const path = join(dir, "config.json");
    await writeFile(path, '{ "maxJobsPerCycle": 3,, }', "utf8");
    const err = await readConfigFile(path).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigFileError);
    expect((err as Error).message).toContain(path);
    expect((err as Error).message).toContain("HỎNG cú pháp JSON");
    expect((err as Error).message).toContain("KHÔNG chạy với cấu hình mặc định");
  });

  it("file rỗng cũng là hỏng cú pháp (JSON.parse lỗi), không phải 'chưa có file'", async () => {
    const dir = await tempDir();
    const path = join(dir, "config.json");
    await writeFile(path, "", "utf8");
    await expect(readConfigFile(path)).rejects.toBeInstanceOf(ConfigFileError);
  });
});
