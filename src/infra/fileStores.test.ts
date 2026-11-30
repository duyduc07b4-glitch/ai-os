import {
  access,
  appendFile,
  mkdtemp,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJob } from "../domain/job.js";
import { verifyChain } from "../domain/journalChain.js";
import { FileDataLock } from "./fileDataLock.js";
import { CorruptQueueError, FileJobStore } from "./fileJobStore.js";
import { FileJournal, JournalCorruptionError } from "./fileJournal.js";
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
    // Bản cũ hơn nữa cũng không có trường cronExpr (trước cải tiến 46).
    expect(loaded[0]?.cronExpr).toBeNull();
    // Và không có trường queue (trước cải tiến 47): chuẩn hoá về
    // hàng đợi mặc định "default" — việc cũ thuộc hàng đợi duy
    // nhất đó, hành vi không đổi.
    expect(loaded[0]?.queue).toBe("default");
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

  it("việc có lịch cron lưu rồi nạp lại nguyên vẹn trường cronExpr (cải tiến 46)", async () => {
    const dir = await tempDir();
    const path = join(dir, "queue.json");
    const cronJob = createJob({
      id: "job-cron",
      title: "Hẹn theo cron",
      kind: "shell",
      commandLine: "date",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
      cronExpr: "*/15 9-17 * * 1-5",
      timeZone: "UTC",
    });
    await new FileJobStore(path).save([cronJob]);
    const reloaded = await new FileJobStore(path).load();
    expect(reloaded).toEqual([cronJob]);
    expect(reloaded[0]?.cronExpr).toBe("*/15 9-17 * * 1-5");
    // 28/11/2026 là Thứ bảy — ngoài Thứ hai–Thứ sáu: lần đầu là
    // Thứ hai 30/11 lúc 09:00.
    expect(reloaded[0]?.nextRunAt).toBe("2026-11-30T09:00:00.000Z");
  });

  it("việc thuộc hàng đợi có tên lưu rồi nạp lại nguyên vẹn trường queue (cải tiến 47)", async () => {
    const dir = await tempDir();
    const path = join(dir, "queue.json");
    const batchJob = createJob({
      id: "job-batch",
      title: "Việc lô",
      kind: "shell",
      commandLine: "date",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
      queue: "batch",
    });
    await new FileJobStore(path).save([batchJob]);
    const reloaded = await new FileJobStore(path).load();
    expect(reloaded).toEqual([batchJob]);
    expect(reloaded[0]?.queue).toBe("batch");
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

describe("FileJobStore — CHỊU FILE HỎNG: cách ly + lỗi rõ ràng, không mất dữ liệu âm thầm (cải tiến 20)", () => {
  it("file JSON hỏng: load ném CorruptQueueError, file được cách ly nguyên vẹn, đường dẫn chính trống", async () => {
    const dir = await tempDir();
    const path = join(dir, "queue.json");
    const corrupt = '[{"id": "job-1", "title": "dở dang", ';
    await writeFile(path, corrupt, "utf8");
    const store = new FileJobStore(path);
    const err = await store.load().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CorruptQueueError);
    const corruptErr = err as CorruptQueueError;
    expect(corruptErr.message).toContain(path);
    expect(corruptErr.message).toContain("BỊ HỎNG");
    expect(corruptErr.message).toContain("Cách khôi phục");
    expect(corruptErr.quarantinePath).not.toBeNull();
    // Bản cách ly giữ NGUYÊN từng byte của file hỏng — dữ liệu còn cứu được.
    await expect(readFile(corruptErr.quarantinePath as string, "utf8")).resolves.toBe(corrupt);
    // Đường dẫn chính không còn file hỏng (không ai ghi đè lên nó nữa).
    await expect(access(path)).rejects.toThrow();
    // Sau khi đã cách ly + báo lỗi nổi bật ở lần phát hiện, lần nạp sau
    // bắt đầu từ hàng đợi trống — dữ liệu gốc vẫn nằm ở bản cách ly.
    await expect(store.load()).resolves.toEqual([]);
  });

  it("file chứa JSON hợp lệ nhưng KHÔNG phải mảng việc: cũng cách ly + ném lỗi", async () => {
    const dir = await tempDir();
    const path = join(dir, "queue.json");
    await writeFile(path, JSON.stringify({ khong: "phai mang" }), "utf8");
    const err = await new FileJobStore(path).load().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CorruptQueueError);
    expect((err as Error).message).toContain("không phải một mảng");
  });

  it("mảng có mục không phải hồ sơ việc (số nguyên): cách ly + ném lỗi thay vì bịa hồ sơ rác", async () => {
    const dir = await tempDir();
    const path = join(dir, "queue.json");
    await writeFile(path, JSON.stringify([5]), "utf8");
    await expect(new FileJobStore(path).load()).rejects.toBeInstanceOf(
      CorruptQueueError,
    );
  });

  it("ghi nguyên tử: sau khi lưu không còn file tạm sót lại; file tạm rác của lần sập cũ không ảnh hưởng việc nạp", async () => {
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
    const names = await readdir(dir);
    expect(names.filter((n) => n.includes(".tmp-"))).toEqual([]);
    // Mô phỏng file tạm viết dở bị bỏ lại bởi một lần sập giữa chừng:
    await writeFile(join(dir, "queue.json.tmp-9999-deadbeef"), "{dở", "utf8");
    await expect(new FileJobStore(path).load()).resolves.toEqual([job]);
  });
});

describe("FileJournal — CHỊU DÒNG CỤT CUỐI vs HỎNG GIỮA FILE (cải tiến 20)", () => {
  it("dòng cuối bị cụt do ghi dở: đọc bỏ qua đoạn cụt, readWarning báo rõ KHÔNG phải gãy chuỗi, verify vẫn đạt", async () => {
    const dir = await tempDir();
    const path = join(dir, "journal.jsonl");
    const journal = new FileJournal(path);
    await journal.append({ at: "t1", event: "a", jobId: null, message: "1" });
    await journal.append({ at: "t2", event: "b", jobId: null, message: "2" });
    // Mô phỏng sập đúng giữa lần ghi thêm thứ ba: nửa dòng, không xuống dòng.
    await appendFile(path, '{"at":"t3","event":"c","jobId":null,"mess', "utf8");
    const reader = new FileJournal(path);
    const entries = await reader.all();
    expect(entries).toHaveLength(2);
    const warning = reader.readWarning();
    expect(warning).not.toBeNull();
    expect(warning).toContain("CỤT do ghi dở");
    expect(warning).toContain("KHÔNG phải gãy chuỗi băm");
    // Chuỗi băm của các mục còn lại NGUYÊN VẸN — hai lỗi khác nhau thật.
    const report = verifyChain(entries, new Sha256Hasher());
    expect(report.ok).toBe(true);
    expect(report.protectedCount).toBe(2);
    // recent() cũng chịu được và cùng cảnh báo.
    await expect(reader.recent(1)).resolves.toHaveLength(1);
  });

  it("ghi thêm SAU dòng cụt: đoạn cụt bị cắt bỏ trước khi ghi, dòng mới không dính vào đoạn cụt, chuỗi nối tiếp đúng", async () => {
    const dir = await tempDir();
    const path = join(dir, "journal.jsonl");
    const journal = new FileJournal(path);
    await journal.append({ at: "t1", event: "a", jobId: null, message: "1" });
    await appendFile(path, '{"at":"t2","event":"b","jobId', "utf8");
    await journal.append({ at: "t3", event: "c", jobId: null, message: "3" });
    const raw = await readFile(path, "utf8");
    const lines = raw.trim().split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
    const entries = await journal.all();
    expect(entries.map((e) => e.event)).toEqual(["a", "c"]);
    const report = verifyChain(entries, new Sha256Hasher());
    expect(report.ok).toBe(true);
    expect(report.protectedCount).toBe(2);
  });

  it("dòng hỏng ở GIỮA file: all() và recent() ném JournalCorruptionError nêu số dòng — không nuốt thành nhật ký trống", async () => {
    const dir = await tempDir();
    const path = join(dir, "journal.jsonl");
    const journal = new FileJournal(path);
    await journal.append({ at: "t1", event: "a", jobId: null, message: "1" });
    await journal.append({ at: "t2", event: "b", jobId: null, message: "2" });
    await journal.append({ at: "t3", event: "c", jobId: null, message: "3" });
    const raw = await readFile(path, "utf8");
    const lines = raw.trim().split("\n");
    lines[1] = "{dong-giua-bi-hong";
    await writeFile(path, `${lines.join("\n")}\n`, "utf8");
    const reader = new FileJournal(path);
    const err = await reader.all().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JournalCorruptionError);
    expect((err as Error).message).toContain("Dòng 2");
    expect((err as Error).message).toContain("GIỮA file");
    await expect(reader.recent(2)).rejects.toBeInstanceOf(
      JournalCorruptionError,
    );
  });

  it("dòng cuối hỏng NHƯNG đã có xuống dòng kết thúc (đã ghi trọn mà vẫn hỏng): lỗi nghiêm trọng, không phải dòng cụt", async () => {
    const dir = await tempDir();
    const path = join(dir, "journal.jsonl");
    const journal = new FileJournal(path);
    await journal.append({ at: "t1", event: "a", jobId: null, message: "1" });
    await appendFile(path, "{hong-nhung-da-ghi-tron}\n", "utf8");
    const reader = new FileJournal(path);
    await expect(reader.all()).rejects.toBeInstanceOf(JournalCorruptionError);
  });

  it("nhật ký sạch: readWarning là null", async () => {
    const dir = await tempDir();
    const journal = new FileJournal(join(dir, "journal.jsonl"));
    await journal.append({ at: "t1", event: "a", jobId: null, message: "1" });
    await journal.all();
    expect(journal.readWarning()).toBeNull();
  });

  it("hai bản nhật ký dùng CHUNG một khoá: 10 lần ghi thêm đồng thời không mất mục, không gãy chuỗi", async () => {
    const dir = await tempDir();
    const path = join(dir, "journal.jsonl");
    const lock = new FileDataLock(join(dir, "LOCK"));
    const sideA = new FileJournal(path, new Sha256Hasher(), lock);
    const sideB = new FileJournal(path, new Sha256Hasher(), lock);
    const appends: Promise<void>[] = [];
    for (let i = 0; i < 5; i += 1) {
      appends.push(
        sideA.append({ at: `a${i}`, event: `a${i}`, jobId: null, message: `${i}` }),
      );
      appends.push(
        sideB.append({ at: `b${i}`, event: `b${i}`, jobId: null, message: `${i}` }),
      );
    }
    await Promise.all(appends);
    const entries = await sideA.all();
    expect(entries).toHaveLength(10);
    const report = verifyChain(entries, new Sha256Hasher());
    expect(report.ok).toBe(true);
    expect(report.protectedCount).toBe(10);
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

describe("FileJobStore — trường kiểm chứng của cải tiến 27", () => {
  it("hồ sơ cũ thiếu verifyCommand/verified nạp thành null/null, không lỗi", async () => {
    const dir = await tempDir();
    const path = join(dir, "queue.json");
    // Hồ sơ viết tay theo định dạng TRƯỚC cải tiến 27: không hề có
    // hai trường verifyCommand/verified.
    const legacy = {
      id: "job-cu-27",
      title: "Việc trước kiểm chứng",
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
      status: "done",
      createdAt: "2026-11-28T00:00:00.000Z",
      startedAt: null,
      finishedAt: null,
      exitCode: 0,
      output: "dau ra gia",
      blockedReason: null,
    };
    await writeFile(path, JSON.stringify([legacy]), "utf8");
    const loaded = await new FileJobStore(path).load();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.verifyCommand).toBeNull();
    expect(loaded[0]?.verified).toBeNull();
    expect(loaded[0]?.title).toBe("Việc trước kiểm chứng");
  });

  it("việc có lệnh kiểm chứng + dấu đã kiểm chứng lưu rồi nạp lại nguyên vẹn", async () => {
    const dir = await tempDir();
    const path = join(dir, "queue.json");
    const job = {
      ...createJob({
        id: "job-verify-27",
        title: "Việc có kiểm chứng",
        kind: "shell",
        commandLine: "date",
        cost: 1,
        createdAt: "2026-11-28T00:00:00.000Z",
        verifyCommand: "grep -q ok",
      }),
      verified: true as const,
    };
    await new FileJobStore(path).save([job]);
    const reloaded = await new FileJobStore(path).load();
    expect(reloaded).toEqual([job]);
    expect(reloaded[0]?.verifyCommand).toBe("grep -q ok");
    expect(reloaded[0]?.verified).toBe(true);
  });
});
