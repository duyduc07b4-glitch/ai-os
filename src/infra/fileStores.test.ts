import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJob } from "../domain/job.js";
import { verifyChain } from "../domain/journalChain.js";
import { FileJobStore } from "./fileJobStore.js";
import { FileJournal } from "./fileJournal.js";
import { FileStopSignal } from "./fileStopSignal.js";
import { Sha256Hasher } from "./sha256Hasher.js";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "ai-os-test-"));
}

describe("FileJobStore — hàng đợi lưu bền qua file JSON", () => {
  it("lưu rồi nạp lại nguyên trạng, kể cả khi tạo store mới (mô phỏng OS mở lại)", async () => {
    const dir = await tempDir();
    const path = join(dir, "queue.json");
    const job = createJob({
      id: "job-1",
      title: "Xem giờ",
      kind: "shell",
      commandLine: "date",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
    });
    await new FileJobStore(path).save([job]);
    const reloaded = await new FileJobStore(path).load();
    expect(reloaded).toEqual([job]);
  });

  it("chưa có file thì hàng đợi trống, không lỗi", async () => {
    const dir = await tempDir();
    await expect(
      new FileJobStore(join(dir, "none.json")).load(),
    ).resolves.toEqual([]);
  });

  it("file cũ thiếu trường lịch giờ tường (runAt/dailyAt) nạp thành null, không lỗi", async () => {
    const dir = await tempDir();
    const path = join(dir, "queue.json");
    // Hồ sơ việc viết tay theo định dạng TRƯỚC khi có lịch giờ tường:
    // không hề có hai trường runAt/dailyAt.
    const legacy = {
      id: "job-cu",
      title: "Việc từ bản cũ",
      kind: "shell",
      commandLine: "date",
      cost: 1,
      priority: 0,
      maxRetries: 0,
      attempts: 0,
      timeoutMs: null,
      everyMs: null,
      nextRunAt: null,
      dependsOn: [],
      artifacts: [],
      status: "queued",
      createdAt: "2026-11-28T00:00:00.000Z",
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      output: "",
      blockedReason: null,
    };
    await writeFile(path, JSON.stringify([legacy]), "utf8");
    const loaded = await new FileJobStore(path).load();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.runAt).toBeNull();
    expect(loaded[0]?.dailyAt).toBeNull();
    expect(loaded[0]?.weeklyDay).toBeNull();
    expect(loaded[0]?.weeklyAt).toBeNull();
    expect(loaded[0]?.monthlyDay).toBeNull();
    expect(loaded[0]?.monthlyAt).toBeNull();
    expect(loaded[0]?.title).toBe("Việc từ bản cũ");
  });

  it("việc có lịch giờ tường lưu rồi nạp lại nguyên vẹn hai trường mới", async () => {
    const dir = await tempDir();
    const path = join(dir, "queue.json");
    const atJob = createJob({
      id: "job-at",
      title: "Hẹn một lần",
      kind: "shell",
      commandLine: "date",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
      runAt: "2026-11-29T09:00:00.000Z",
    });
    const dailyJob = createJob({
      id: "job-daily",
      title: "Hẹn hằng ngày",
      kind: "shell",
      commandLine: "date",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
      dailyAt: "09:00",
      timeZone: "UTC",
    });
    await new FileJobStore(path).save([atJob, dailyJob]);
    const reloaded = await new FileJobStore(path).load();
    expect(reloaded).toEqual([atJob, dailyJob]);
    expect(reloaded[1]?.nextRunAt).toBe("2026-11-28T09:00:00.000Z");
  });

  it("việc có lịch tuần/tháng lưu rồi nạp lại nguyên vẹn các trường mới", async () => {
    const dir = await tempDir();
    const path = join(dir, "queue.json");
    const weeklyJob = createJob({
      id: "job-weekly",
      title: "Hẹn hằng tuần",
      kind: "shell",
      commandLine: "date",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
      weeklyDay: 1,
      weeklyAt: "09:00",
      timeZone: "UTC",
    });
    const monthlyJob = createJob({
      id: "job-monthly",
      title: "Hẹn hằng tháng",
      kind: "shell",
      commandLine: "date",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
      monthlyDay: 31,
      monthlyAt: "09:00",
      timeZone: "UTC",
    });
    await new FileJobStore(path).save([weeklyJob, monthlyJob]);
    const reloaded = await new FileJobStore(path).load();
    expect(reloaded).toEqual([weeklyJob, monthlyJob]);
    // 28/11/2026 là Thứ bảy: thứ hai kế tiếp là 30/11; ngày 31 kế tiếp
    // là 31/12 (tháng 11 chỉ có 30 ngày).
    expect(reloaded[0]?.nextRunAt).toBe("2026-11-30T09:00:00.000Z");
    expect(reloaded[1]?.nextRunAt).toBe("2026-12-31T09:00:00.000Z");
  });
});

describe("FileJournal — nhật ký chỉ-ghi-thêm", () => {
  it("ghi nối tiếp và đọc lại n sự kiện gần nhất đúng thứ tự", async () => {
    const dir = await tempDir();
    const journal = new FileJournal(join(dir, "journal.jsonl"));
    await journal.append({ at: "t1", event: "a", jobId: null, message: "1" });
    await journal.append({ at: "t2", event: "b", jobId: null, message: "2" });
    await journal.append({ at: "t3", event: "c", jobId: null, message: "3" });
    const recent = await journal.recent(2);
    expect(recent.map((e) => e.event)).toEqual(["b", "c"]);
    const raw = await readFile(join(dir, "journal.jsonl"), "utf8");
    expect(raw.trim().split("\n")).toHaveLength(3);
  });
});

describe("FileJournal — chuỗi băm toàn vẹn (SHA-256 thật)", () => {
  it("mỗi mục ghi ra đều mang hash 64 ký tự hex và verify khớp toàn chuỗi", async () => {
    const dir = await tempDir();
    const journal = new FileJournal(join(dir, "journal.jsonl"));
    await journal.append({ at: "t1", event: "a", jobId: null, message: "1" });
    await journal.append({ at: "t2", event: "b", jobId: "j1", message: "2" });
    const entries = await journal.all();
    expect(entries).toHaveLength(2);
    for (const e of entries) {
      expect(e.hash).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(entries[0]?.hash).not.toBe(entries[1]?.hash);
    const report = verifyChain(entries, new Sha256Hasher());
    expect(report.ok).toBe(true);
    expect(report.protectedCount).toBe(2);
  });

  it("chuỗi nối tiếp đúng khi tạo journal mới trên cùng file (mô phỏng OS mở lại)", async () => {
    const dir = await tempDir();
    const path = join(dir, "journal.jsonl");
    const first = new FileJournal(path);
    await first.append({ at: "t1", event: "a", jobId: null, message: "1" });
    await first.append({ at: "t2", event: "b", jobId: null, message: "2" });
    const second = new FileJournal(path);
    await second.append({ at: "t3", event: "c", jobId: null, message: "3" });
    const report = verifyChain(await second.all(), new Sha256Hasher());
    expect(report.ok).toBe(true);
    expect(report.protectedCount).toBe(3);
  });

  it("hai tiến trình ghi XEN KẼ vào cùng file (serve + add): chuỗi vẫn nối tiếp, verify đạt", async () => {
    const dir = await tempDir();
    const path = join(dir, "journal.jsonl");
    // Hai instance = hai tiến trình độc lập, mỗi cái chỉ nhớ trạng thái của mình.
    const serveSide = new FileJournal(path);
    const addSide = new FileJournal(path);
    await serveSide.append({ at: "t1", event: "serve.started", jobId: null, message: "1" });
    await serveSide.append({ at: "t2", event: "cycle.end", jobId: null, message: "2" });
    // Tiến trình `add` ghi xen một mục vào giữa lúc serve đang chạy.
    await addSide.append({ at: "t3", event: "job.enqueued", jobId: null, message: "3" });
    // Serve ghi tiếp: phải nối chuỗi từ mục của `add`, không phải từ băm nhớ cũ.
    await serveSide.append({ at: "t4", event: "cycle.start", jobId: null, message: "4" });
    const entries = await serveSide.all();
    expect(entries).toHaveLength(4);
    const report = verifyChain(entries, new Sha256Hasher());
    expect(report.ok).toBe(true);
    expect(report.protectedCount).toBe(4);
  });

  it("file nhật ký cũ viết tay (không có hash) vẫn nạp được và verify báo đoạn chưa bảo vệ, không lỗi giả", async () => {
    const dir = await tempDir();
    const path = join(dir, "journal.jsonl");
    const legacyLines = [
      { at: "t1", event: "a", jobId: null, message: "cũ 1" },
      { at: "t2", event: "b", jobId: null, message: "cũ 2" },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n");
    await writeFile(path, `${legacyLines}\n`, "utf8");
    const journal = new FileJournal(path);
    const entries = await journal.all();
    expect(entries).toHaveLength(2);
    expect(entries[0]?.hash).toBeUndefined();
    const report = verifyChain(entries, new Sha256Hasher());
    expect(report.ok).toBe(true);
    expect(report.unprotectedCount).toBe(2);
    expect(report.protectedCount).toBe(0);
  });

  it("ghi tiếp vào file cũ: mục mới có hash, chuỗi bắt đầu sau đoạn cũ và verify đạt", async () => {
    const dir = await tempDir();
    const path = join(dir, "journal.jsonl");
    await writeFile(
      path,
      `${JSON.stringify({ at: "t1", event: "a", jobId: null, message: "cũ" })}\n`,
      "utf8",
    );
    const journal = new FileJournal(path);
    await journal.append({ at: "t2", event: "b", jobId: null, message: "mới" });
    const entries = await journal.all();
    expect(entries[1]?.hash).toMatch(/^[0-9a-f]{64}$/);
    const report = verifyChain(entries, new Sha256Hasher());
    expect(report.ok).toBe(true);
    expect(report.unprotectedCount).toBe(1);
    expect(report.protectedCount).toBe(1);
  });
});

describe("FileStopSignal — công tắc STOP bằng file", () => {
  it("chưa có file STOP thì không dừng; tạo file là dừng; xoá file là chạy lại", async () => {
    const dir = await tempDir();
    const signal = new FileStopSignal(join(dir, "STOP"));
    await expect(signal.isStopped()).resolves.toBe(false);
    await signal.engage("2026-11-28T00:00:00.000Z");
    await expect(signal.isStopped()).resolves.toBe(true);
    await signal.release();
    await expect(signal.isStopped()).resolves.toBe(false);
  });
});
