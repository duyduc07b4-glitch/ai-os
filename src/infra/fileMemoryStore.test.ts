// Test kho BỘ NHỚ DỰ ÁN trên file thật (cải tiến 28): ghi/đọc
// JSONL chỉ-ghi-thêm, chịu dòng cụt cuối do ghi dở, và hỏng giữa
// file là lỗi nghiêm trọng — cùng kỷ luật FileJournal. Dữ liệu
// đều là dữ liệu GIẢ rõ ràng.
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryEntry } from "../domain/ports.js";
import { FileMemoryStore, MemoryCorruptionError } from "./fileMemoryStore.js";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "ai-os-memory-test-"));
}

const entry1: MemoryEntry = {
  topic: "deploy demo-app",
  content: "Nội dung giả số một.",
  source: "job-gia-1",
  at: "2026-11-30T00:00:00.000Z",
};
const entry2: MemoryEntry = {
  topic: "staging",
  content: "Nội dung giả số hai ở https://staging.example.invalid",
  source: "cli",
  at: "2026-11-30T01:00:00.000Z",
};

describe("FileMemoryStore — kho bộ nhớ dự án bằng file JSONL", () => {
  it("ghi rồi đọc lại nguyên trạng, kể cả qua store mới (mô phỏng OS mở lại); file nằm ở thư mục con memory/", async () => {
    const dir = await tempDir();
    const path = join(dir, "memory", "entries.jsonl");
    const store = new FileMemoryStore(path);
    await store.append(entry1);
    await store.append(entry2);
    expect(await store.list()).toEqual([entry1, entry2]);
    expect(await new FileMemoryStore(path).list()).toEqual([entry1, entry2]);
    // Mỗi mục đúng một dòng JSON trong file.
    const raw = await readFile(path, "utf8");
    expect(raw.trim().split("\n")).toHaveLength(2);
    expect(store.readWarning()).toBeNull();
  });

  it("chưa có file → kho trống, không cảnh báo", async () => {
    const dir = await tempDir();
    const store = new FileMemoryStore(join(dir, "memory", "entries.jsonl"));
    expect(await store.list()).toEqual([]);
    expect(store.readWarning()).toBeNull();
  });

  it("dòng cuối bị CỤT do ghi dở: đọc bỏ qua + cảnh báo; lần ghi kế tiếp cắt đoạn cụt rồi ghi tiếp sạch", async () => {
    const dir = await tempDir();
    const path = join(dir, "entries.jsonl");
    await writeFile(
      path,
      `${JSON.stringify(entry1)}\n{"topic":"dở dang","content":"chưa k`,
      "utf8",
    );
    const store = new FileMemoryStore(path);
    expect(await store.list()).toEqual([entry1]);
    expect(store.readWarning()).toContain("CỤT do ghi dở");
    await store.append(entry2);
    expect(await new FileMemoryStore(path).list()).toEqual([entry1, entry2]);
  });

  it("dòng hỏng Ở GIỮA file → ném MemoryCorruptionError nêu số dòng, không nuốt thành kho trống", async () => {
    const dir = await tempDir();
    const path = join(dir, "entries.jsonl");
    await writeFile(
      path,
      `${JSON.stringify(entry1)}\nkhông-phải-json\n${JSON.stringify(entry2)}\n`,
      "utf8",
    );
    const store = new FileMemoryStore(path);
    await expect(store.list()).rejects.toThrow(MemoryCorruptionError);
    await expect(store.list()).rejects.toThrow("Dòng 2");
  });

  it("dòng JSON hợp lệ nhưng SAI HÌNH DẠNG mục nhớ ở giữa file → cũng là hỏng nghiêm trọng", async () => {
    const dir = await tempDir();
    const path = join(dir, "entries.jsonl");
    await writeFile(
      path,
      `${JSON.stringify({ topic: 42 })}\n${JSON.stringify(entry1)}\n`,
      "utf8",
    );
    const store = new FileMemoryStore(path);
    await expect(store.list()).rejects.toThrow(MemoryCorruptionError);
  });
});
