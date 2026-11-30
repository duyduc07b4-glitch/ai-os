// Test kho BỘ NHỚ DỰ ÁN trên file thật (cải tiến 28): ghi/đọc
// JSONL chỉ-ghi-thêm, chịu dòng cụt cuối do ghi dở, và hỏng giữa
// file là lỗi nghiêm trọng — cùng kỷ luật FileJournal. Dữ liệu
// đều là dữ liệu GIẢ rõ ràng.
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyChain } from "../domain/journalChain.js";
import { Kernel } from "../domain/kernel.js";
import { memoryEntryId } from "../domain/memory.js";
import { defaultPolicyConfig } from "../domain/policy.js";
import type {
  Clock,
  IdGen,
  JobStore,
  MemoryEntry,
  Sleeper,
  StopSignal,
} from "../domain/ports.js";
import type { Job } from "../domain/job.js";
import { FileJournal } from "./fileJournal.js";
import { FileMemoryStore, MemoryCorruptionError } from "./fileMemoryStore.js";
import { Sha256Hasher } from "./sha256Hasher.js";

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

describe("FileMemoryStore — xoá mục theo định danh (cải tiến 32)", () => {
  it("(a) remove đúng mục theo id: trả mục đã xoá, mục khác nguyên vẹn trong file và qua store mới", async () => {
    const dir = await tempDir();
    const path = join(dir, "memory", "entries.jsonl");
    const store = new FileMemoryStore(path);
    await store.append(entry1);
    await store.append(entry2);
    const removed = await store.remove(memoryEntryId(entry1));
    expect(removed).toEqual(entry1);
    expect(await store.list()).toEqual([entry2]);
    expect(await new FileMemoryStore(path).list()).toEqual([entry2]);
    // File sau xoá vẫn là JSONL thuần: đúng một dòng, đúng là entry2.
    const raw = await readFile(path, "utf8");
    expect(raw).toBe(`${JSON.stringify(entry2)}\n`);
    // Id của mục còn lại không đổi sau lần ghi lại toàn bộ file.
    expect(memoryEntryId((await store.list())[0] as MemoryEntry)).toBe(
      memoryEntryId(entry2),
    );
  });

  it("(d) remove id không tồn tại → null, file giữ nguyên từng byte; chưa có file → null", async () => {
    const dir = await tempDir();
    const path = join(dir, "entries.jsonl");
    const store = new FileMemoryStore(path);
    await store.append(entry1);
    const before = await readFile(path, "utf8");
    expect(await store.remove("0000000000000000")).toBeNull();
    expect(await readFile(path, "utf8")).toBe(before);
    expect(await store.list()).toEqual([entry1]);

    const missing = new FileMemoryStore(join(dir, "chua-co", "entries.jsonl"));
    expect(await missing.remove(memoryEntryId(entry1))).toBeNull();
  });

  it("(e) kho ĐỊNH DẠNG CŨ của bản #28 (ghi tay JSONL thuần, chưa từng có khái niệm id) vẫn đọc + xoá được", async () => {
    const dir = await tempDir();
    const path = join(dir, "entries.jsonl");
    await writeFile(
      path,
      `${JSON.stringify(entry1)}\n${JSON.stringify(entry2)}\n`,
      "utf8",
    );
    const store = new FileMemoryStore(path);
    expect(await store.list()).toEqual([entry1, entry2]);
    expect(await store.remove(memoryEntryId(entry2))).toEqual(entry2);
    expect(await store.list()).toEqual([entry1]);
  });

  it("remove khi file có đoạn cụt cuối do ghi dở: xoá xong, đoạn cụt cũng được dọn, kho đọc sạch", async () => {
    const dir = await tempDir();
    const path = join(dir, "entries.jsonl");
    await writeFile(
      path,
      `${JSON.stringify(entry1)}\n${JSON.stringify(entry2)}\n{"topic":"dở dang","content":"chưa k`,
      "utf8",
    );
    const store = new FileMemoryStore(path);
    expect(await store.remove(memoryEntryId(entry1))).toEqual(entry1);
    const fresh = new FileMemoryStore(path);
    expect(await fresh.list()).toEqual([entry2]);
    expect(fresh.readWarning()).toBeNull();
    expect(await readFile(path, "utf8")).toBe(`${JSON.stringify(entry2)}\n`);
  });

  it("xoá mục CUỐI CÙNG còn lại → file rỗng hợp lệ, list trả mảng rỗng, ghi thêm sau đó vẫn chạy", async () => {
    const dir = await tempDir();
    const path = join(dir, "entries.jsonl");
    const store = new FileMemoryStore(path);
    await store.append(entry1);
    expect(await store.remove(memoryEntryId(entry1))).toEqual(entry1);
    expect(await store.list()).toEqual([]);
    expect(await readFile(path, "utf8")).toBe("");
    await store.append(entry2);
    expect(await store.list()).toEqual([entry2]);
  });
});

describe("Tích hợp nhân + kho thật + nhật ký thật — xoá mục nhớ (cải tiến 32)", () => {
  class MemJobStore implements JobStore {
    private jobs: Job[] = [];
    async load(): Promise<Job[]> {
      return structuredClone(this.jobs);
    }
    async save(jobs: Job[]): Promise<void> {
      this.jobs = structuredClone(jobs);
    }
  }

  it("(c) removeMemory qua nhân: mục biến khỏi kho, sự kiện memory.removed vào nhật ký và chuỗi băm vẫn NGUYÊN VẸN", async () => {
    const dir = await tempDir();
    const journal = new FileJournal(join(dir, "journal.jsonl"));
    const memoryStore = new FileMemoryStore(
      join(dir, "memory", "entries.jsonl"),
    );
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const clock: Clock = { nowIso: () => "2026-11-30T03:00:00.000Z" };
    const stop: StopSignal = { isStopped: async () => false };
    const sleeper: Sleeper = { sleep: async () => {} };
    const kernel = new Kernel({
      store: new MemJobStore(),
      journal,
      stopSignal: stop,
      workers: {},
      clock,
      idGen,
      sleeper,
      config: defaultPolicyConfig,
      memoryStore,
    });

    const added = await kernel.addMemory(
      "deploy demo-app",
      "Bài học giả: luôn kiểm chứng trước khi phát hành.",
    );
    const id = memoryEntryId(added);
    const removed = await kernel.removeMemory(id);
    expect(removed).toEqual(added);
    expect(await kernel.listMemory()).toEqual([]);

    const entries = await journal.all();
    const removedEvents = entries.filter((e) => e.event === "memory.removed");
    expect(removedEvents).toHaveLength(1);
    expect(removedEvents[0]?.message).toContain(id);
    expect(removedEvents[0]?.message).toContain("deploy demo-app");
    // Toàn bộ nhật ký (memory.added + memory.removed) verify chuỗi băm đạt.
    const report = verifyChain(entries, new Sha256Hasher());
    expect(report.ok).toBe(true);
  });
});
