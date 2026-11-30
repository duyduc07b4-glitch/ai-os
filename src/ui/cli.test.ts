// Test giao diện dòng lệnh — tập trung vào lệnh `stats` (sổ công sức).
// Kho giả định nghĩa ngay trong test (lớp ui không import infra, đúng
// cổng của khung); nhật ký được nạp sẵn các sự kiện kết thúc lần chạy
// có số đo để kiểm chứng tổng hợp đầu-cuối qua đúng đường CLI.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Job } from "../domain/job.js";
import { Kernel } from "../domain/kernel.js";
import type {
  Clock,
  Hasher,
  IdGen,
  Journal,
  JournalEntry,
  JobStore,
  MemoryEntry,
  MemoryStore,
  Sleeper,
  StopSignal,
  TraceSpan,
  TraceStore,
  WorkerResult,
  WorkerRunInput,
  WorkerRunner,
  WorktreeApplier,
} from "../domain/ports.js";
import { memoryEntryId } from "../domain/memory.js";
import { defaultPolicyConfig, type PolicyConfig } from "../domain/policy.js";
import { runCli, type CliDeps } from "./cli.js";
import { isVersionRequest, packageVersion, versionLine } from "./version.js";

class MemStore implements JobStore {
  private jobs: Job[] = [];
  async load(): Promise<Job[]> {
    return structuredClone(this.jobs);
  }
  async save(jobs: Job[]): Promise<void> {
    this.jobs = structuredClone(jobs);
  }
}

class MemJournal implements Journal {
  entries: JournalEntry[] = [];
  async append(entry: JournalEntry): Promise<void> {
    this.entries.push(entry);
  }
  async recent(limit: number): Promise<JournalEntry[]> {
    return this.entries.slice(-limit);
  }
  async all(): Promise<JournalEntry[]> {
    return [...this.entries];
  }
}

const fixedClock: Clock = { nowIso: () => "2026-11-28T00:00:00.000Z" };
const noSleep: Sleeper = { sleep: async () => {} };

function makeDeps(journal: MemJournal): CliDeps {
  let counter = 0;
  const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
  const stop: StopSignal = { isStopped: async () => false };
  const workers: Partial<Record<Job["kind"], WorkerRunner>> = {};
  const kernel = new Kernel({
    store: new MemStore(),
    journal,
    stopSignal: stop,
    workers,
    clock: fixedClock,
    idGen,
    sleeper: noSleep,
    config: defaultPolicyConfig,
  });
  const hasher: Hasher = { sha256: (text: string) => `h-${text.length}` };
  return {
    kernel,
    journal,
    hasher,
    config: defaultPolicyConfig,
    isStopped: async () => false,
    engageStop: async () => {},
    releaseStop: async () => {},
    dashboardToken: null,
  };
}

function collect(): { out: (text: string) => void; text: () => string } {
  const parts: string[] = [];
  return {
    out: (text: string) => {
      parts.push(text);
    },
    text: () => parts.join(""),
  };
}

describe("CLI — lệnh stats (sổ công sức)", () => {
  it("tổng hợp đúng từ nhật ký mẫu: theo việc + toàn hệ thống + tỉ lệ lỗi", async () => {
    const journal = new MemJournal();
    const deps = makeDeps(journal);
    const jobA = await deps.kernel.enqueue({
      title: "Việc A",
      kind: "mock",
      commandLine: "echo a",
    });
    const jobB = await deps.kernel.enqueue({
      title: "Việc B",
      kind: "mock",
      commandLine: "echo b",
    });
    // Nạp tay các sự kiện kết thúc lần chạy có số đo (đúng dạng nhân ghi):
    journal.entries.push(
      {
        at: "2026-11-28T01:00:00.000Z",
        event: "job.done",
        jobId: jobA.id,
        message: "Hoàn thành (mã thoát 0).",
        metrics: {
          durationMs: 1000,
          exitCode: 0,
          signal: null,
          cpuMs: 200,
          peakMemoryBytes: 10_485_760,
        },
      },
      {
        at: "2026-11-28T01:01:00.000Z",
        event: "job.done",
        jobId: jobA.id,
        message: "Hoàn thành (mã thoát 0).",
        metrics: {
          durationMs: 3000,
          exitCode: 0,
          signal: null,
          cpuMs: 400,
          peakMemoryBytes: 20_971_520,
        },
      },
      {
        at: "2026-11-28T01:02:00.000Z",
        event: "job.timeout",
        jobId: jobB.id,
        message: "Quá thời gian cho phép.",
        metrics: {
          durationMs: 500,
          exitCode: null,
          signal: "SIGTERM",
          cpuMs: 100,
          peakMemoryBytes: 5_242_880,
        },
      },
      // Một lần chạy thuộc nhật ký cũ (không số đo) của việc A:
      {
        at: "2026-11-20T01:00:00.000Z",
        event: "job.failed",
        jobId: jobA.id,
        message: "Thất bại (mã thoát 1).",
      },
    );

    const sink = collect();
    const code = await runCli(["stats"], deps, sink.out);
    expect(code).toBe(0);
    const text = sink.text();
    // Việc A: 3 lần chạy (2 done + 1 failed cũ), tổng 4s, trung bình 2s, gần nhất 3s.
    expect(text).toContain(
      "Việc A — 3 lần chạy (xong 2, lỗi 1, quá giờ 0), tổng thời lượng 4s, trung bình 2s, lần gần nhất 3s, CPU 600ms, bộ nhớ đỉnh 20.0MB",
    );
    // Việc B: 1 lần timeout 500ms.
    expect(text).toContain(
      "Việc B — 1 lần chạy (xong 0, lỗi 0, quá giờ 1), tổng thời lượng 500ms, trung bình 500ms, lần gần nhất 500ms, CPU 100ms, bộ nhớ đỉnh 5.0MB",
    );
    // Toàn hệ thống: 4 lần chạy, tỉ lệ lỗi (1 failed + 1 timeout)/4 = 50%.
    expect(text).toContain(
      "TOÀN HỆ THỐNG: 4 lần chạy (xong 2, lỗi 1, quá giờ 1), tỉ lệ lỗi 50.0%, tổng thời lượng 4.5s, trung bình 1.5s, CPU 700ms, bộ nhớ đỉnh 20.0MB",
    );
    expect(text).toContain("1 lần chạy thuộc nhật ký cũ");
  });

  it("thời lượng kiểm chứng (cải tiến 34): hiện đoạn kiểm chứng cho việc/toàn hệ thống khi có lần chạy qua kiểm chứng; việc chưa từng kiểm chứng giữ nguyên dòng cũ", async () => {
    const journal = new MemJournal();
    const deps = makeDeps(journal);
    const jobA = await deps.kernel.enqueue({
      title: "Việc A",
      kind: "mock",
      commandLine: "echo a",
    });
    const jobB = await deps.kernel.enqueue({
      title: "Việc B",
      kind: "mock",
      commandLine: "echo b",
    });
    journal.entries.push(
      {
        at: "2026-11-30T01:00:00.000Z",
        event: "job.done",
        jobId: jobA.id,
        message: "Hoàn thành (mã thoát 0).",
        metrics: {
          durationMs: 1000,
          exitCode: 0,
          signal: null,
          cpuMs: null,
          peakMemoryBytes: null,
          verifyDurationMs: 100,
        },
      },
      {
        at: "2026-11-30T01:01:00.000Z",
        event: "job.failed",
        jobId: jobA.id,
        message: "Kiểm chứng trượt.",
        metrics: {
          durationMs: 1000,
          exitCode: 0,
          signal: null,
          cpuMs: null,
          peakMemoryBytes: null,
          verifyDurationMs: 250,
        },
      },
      {
        at: "2026-11-30T01:02:00.000Z",
        event: "job.done",
        jobId: jobB.id,
        message: "Hoàn thành (mã thoát 0).",
        metrics: {
          durationMs: 500,
          exitCode: 0,
          signal: null,
          cpuMs: null,
          peakMemoryBytes: null,
        },
      },
    );

    const sink = collect();
    const code = await runCli(["stats"], deps, sink.out);
    expect(code).toBe(0);
    const text = sink.text();
    // Việc A: 2 lần qua kiểm chứng (1 đạt qua job.done, 1 trượt qua
    // job.failed), tổng thời lượng kiểm chứng 100 + 250 = 350ms.
    expect(text).toContain(
      "kiểm chứng 2 lần, tổng thời lượng kiểm chứng 350ms",
    );
    // Việc B chưa từng kiểm chứng: dòng của nó KHÔNG có đoạn kiểm
    // chứng — hiển thị y hệt trước cải tiến 34.
    const lineB = text.split("\n").find((line) => line.includes("Việc B"));
    expect(lineB).toBeDefined();
    expect(lineB).not.toContain("kiểm chứng");
    // Toàn hệ thống cũng mang đoạn kiểm chứng đúng một chỗ.
    const totalsLine = text
      .split("\n")
      .find((line) => line.startsWith("TOÀN HỆ THỐNG"));
    expect(totalsLine).toContain(
      "kiểm chứng 2 lần, tổng thời lượng kiểm chứng 350ms",
    );
  });

  it("nhật ký chưa có lần chạy nào: báo rỗng rõ ràng, mã thoát 0", async () => {
    const deps = makeDeps(new MemJournal());
    const sink = collect();
    const code = await runCli(["stats"], deps, sink.out);
    expect(code).toBe(0);
    expect(sink.text()).toContain("chưa có lần chạy nào");
    expect(sink.text()).toContain("TOÀN HỆ THỐNG: 0 lần chạy");
  });
});

describe("CLI — việc worktree (--worktree + artifacts)", () => {
  /** Deps có kho lộ ra ngoài để test gieo hồ sơ việc đã chạy xong. */
  function makeExposedDeps(): { deps: CliDeps; store: MemStore } {
    const store = new MemStore();
    const journal = new MemJournal();
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const stop: StopSignal = { isStopped: async () => false };
    const kernel = new Kernel({
      store,
      journal,
      stopSignal: stop,
      workers: {},
      clock: fixedClock,
      idGen,
      sleeper: noSleep,
      config: defaultPolicyConfig,
    });
    const hasher: Hasher = { sha256: (text: string) => `h-${text.length}` };
    return {
      store,
      deps: {
        kernel,
        journal,
        hasher,
        config: defaultPolicyConfig,
        isStopped: async () => false,
        engageStop: async () => {},
        releaseStop: async () => {},
        dashboardToken: null,
      },
    };
  }

  it("add --worktree <đường tương đối>: hồ sơ lưu đường TUYỆT ĐỐI đã phân giải, list hiện nguồn worktree", async () => {
    const { deps } = makeExposedDeps();
    const sink = collect();
    const code = await runCli(
      [
        "add",
        "--title",
        "Việc WT",
        "--kind",
        "shell",
        "--cmd",
        "echo hi",
        "--worktree",
        "du-an-mau",
      ],
      deps,
      sink.out,
    );
    expect(code).toBe(0);
    const expected = `${process.cwd()}/du-an-mau`.replace(/\\/g, "/");
    const jobs = await deps.kernel.listJobs();
    expect(jobs[0]?.worktreeSource).toBe(expected);

    const listSink = collect();
    await runCli(["list"], deps, listSink.out);
    expect(listSink.text()).toContain(`worktree: ${expected}`);
  });

  it("add --worktree /etc: bị từ chối ngay, mã thoát 1, lý do rõ", async () => {
    const { deps } = makeExposedDeps();
    const sink = collect();
    const code = await runCli(
      [
        "add",
        "--title",
        "Việc WT cấm",
        "--kind",
        "shell",
        "--cmd",
        "echo hi",
        "--worktree",
        "/etc",
      ],
      deps,
      sink.out,
    );
    expect(code).toBe(1);
    expect(sink.text()).toContain("bị cấm");
    expect(await deps.kernel.listJobs()).toEqual([]);
  });

  it("artifacts của việc worktree đã chạy: in bảng kê thay đổi kèm băm + ghi chú không tự gộp", async () => {
    const { deps, store } = makeExposedDeps();
    const job = await deps.kernel.enqueue({
      title: "Việc WT đã chạy",
      kind: "mock",
      commandLine: "mock-lam",
      worktreeSource: "/home/ban/du-an",
    });
    const jobs = await store.load();
    const first = jobs[0];
    if (!first) {
      throw new Error("Test phải có đúng việc vừa nạp trong kho.");
    }
    const seeded: Job = {
      ...first,
      status: "done" as const,
      startedAt: "2026-11-28T01:00:00.000Z",
      finishedAt: "2026-11-28T01:00:01.000Z",
      worktreeChanges: [
        {
          path: "moi.txt",
          kind: "added" as const,
          sizeBytes: 3,
          sha256: "a".repeat(64),
          sourceSha256: null,
          linkTarget: null,
          sourceLinkTarget: null,
          oversized: false,
        },
        {
          path: "data.txt",
          kind: "deleted" as const,
          sizeBytes: 12,
          sha256: null,
          sourceSha256: "b".repeat(64),
          linkTarget: null,
          sourceLinkTarget: null,
          oversized: false,
        },
      ],
    };
    await store.save([seeded]);

    const sink = collect();
    const code = await runCli(["artifacts", job.id], deps, sink.out);
    expect(code).toBe(0);
    const text = sink.text();
    expect(text).toContain("Bảng kê thay đổi worktree");
    expect(text).toContain("[thêm] moi.txt");
    expect(text).toContain(`sha256 (ở bản sao): ${"a".repeat(64)}`);
    expect(text).toContain("[xoá] data.txt");
    expect(text).toContain("không tự gộp về thư mục nguồn");
  });
});

describe("CLI — apply-worktree (gộp bảng kê worktree về nguồn)", () => {
  /** Bộ gộp GIẢ: mọi dòng đều "sẵn sàng", gộp trả số đếm cố định — test chỉ soi đường CLI + nhân. Có danh sách chọn (gộp chọn lọc) thì kế hoạch chỉ gồm các dòng được chọn, như bộ gộp thật. */
  const fakeApplier: WorktreeApplier = {
    async plan(job: Job, onlyPaths?: readonly string[]) {
      return job.worktreeChanges
        .filter(
          (change) =>
            onlyPaths === undefined || onlyPaths.includes(change.path),
        )
        .map((change) => ({
          change,
          status: "ready" as const,
          reason: null,
        }));
    },
    async apply() {
      return { written: 1, symlinks: 0, deleted: 1 };
    },
  };

  function makeApplyDeps(): { deps: CliDeps; store: MemStore } {
    const store = new MemStore();
    const journal = new MemJournal();
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const stop: StopSignal = { isStopped: async () => false };
    const kernel = new Kernel({
      store,
      journal,
      stopSignal: stop,
      workers: {},
      clock: fixedClock,
      idGen,
      sleeper: noSleep,
      config: defaultPolicyConfig,
      worktreeApplier: fakeApplier,
    });
    const hasher: Hasher = { sha256: (text: string) => `h-${text.length}` };
    return {
      store,
      deps: {
        kernel,
        journal,
        hasher,
        config: defaultPolicyConfig,
        isStopped: async () => false,
        engageStop: async () => {},
        releaseStop: async () => {},
        dashboardToken: null,
      },
    };
  }

  /** Gieo một việc worktree đã chạy xong, có bảng kê 2 dòng (1 thêm, 1 xoá). */
  async function seedAppliedCandidate(
    deps: CliDeps,
    store: MemStore,
  ): Promise<string> {
    const job = await deps.kernel.enqueue({
      title: "Việc WT chờ gộp",
      kind: "mock",
      commandLine: "mock-lam",
      worktreeSource: "/home/ban/du-an",
    });
    const jobs = await store.load();
    const first = jobs[0];
    if (!first) {
      throw new Error("Test phải có đúng việc vừa nạp trong kho.");
    }
    const seeded: Job = {
      ...first,
      status: "done" as const,
      startedAt: "2026-11-28T01:00:00.000Z",
      finishedAt: "2026-11-28T01:00:01.000Z",
      worktreeChanges: [
        {
          path: "moi.txt",
          kind: "added" as const,
          sizeBytes: 3,
          sha256: "a".repeat(64),
          sourceSha256: null,
          linkTarget: null,
          sourceLinkTarget: null,
          oversized: false,
        },
        {
          path: "data.txt",
          kind: "deleted" as const,
          sizeBytes: 12,
          sha256: null,
          sourceSha256: "b".repeat(64),
          linkTarget: null,
          sourceLinkTarget: null,
          oversized: false,
        },
      ],
    };
    await store.save([seeded]);
    return job.id;
  }

  it("dry-run: in kế hoạch sẵn sàng, mã 0, không đánh dấu đã gộp; gộp thật: mã 0 + số tệp; gộp lần hai: mã 1", async () => {
    const { deps, store } = makeApplyDeps();
    const jobId = await seedAppliedCandidate(deps, store);

    const drySink = collect();
    const dryCode = await runCli(
      ["apply-worktree", jobId, "--dry-run"],
      deps,
      drySink.out,
    );
    expect(dryCode).toBe(0);
    expect(drySink.text()).toContain("Kế hoạch gộp worktree");
    expect(drySink.text()).toContain("[thêm] moi.txt — sẵn sàng");
    expect(drySink.text()).toContain("Chạy thử (dry-run)");
    expect(
      (await store.load())[0]?.worktreeAppliedAt,
    ).toBeNull();

    const sink = collect();
    const code = await runCli(["apply-worktree", jobId], deps, sink.out);
    expect(code).toBe(0);
    expect(sink.text()).toContain(
      "Đã gộp về nguồn: 1 tệp ghi, 0 liên kết mềm, 1 mục xoá",
    );
    expect((await store.load())[0]?.worktreeAppliedAt).not.toBeNull();

    const againSink = collect();
    const againCode = await runCli(
      ["apply-worktree", jobId],
      deps,
      againSink.out,
    );
    expect(againCode).toBe(1);
    expect(againSink.text()).toContain("ĐÃ được gộp");
  });

  it("thiếu jobId / id lạ: mã 1 kèm lý do rõ", async () => {
    const { deps } = makeApplyDeps();
    const noId = collect();
    expect(await runCli(["apply-worktree"], deps, noId.out)).toBe(1);
    expect(noId.text()).toContain("Thiếu tham số");
    const unknown = collect();
    expect(await runCli(["apply-worktree", "job-la"], deps, unknown.out)).toBe(
      1,
    );
    expect(unknown.text()).toContain("không tồn tại");
  });

  it("--files: gộp chọn lọc chỉ in dòng được chọn + ghi chú chọn lọc; gộp nốt phần còn lại thì đánh dấu đã gộp", async () => {
    const { deps, store } = makeApplyDeps();
    const jobId = await seedAppliedCandidate(deps, store);

    const sink = collect();
    const code = await runCli(
      ["apply-worktree", jobId, "--files", "moi.txt"],
      deps,
      sink.out,
    );
    expect(code).toBe(0);
    const text = sink.text();
    expect(text).toContain("Gộp chọn lọc: chỉ 1/2 dòng bảng kê được chọn");
    expect(text).toContain("Kiểm chứng xung đột CHỈ áp cho các file được chọn");
    expect(text).toContain("[thêm] moi.txt — sẵn sàng");
    expect(text).not.toContain("[xoá] data.txt");
    expect(text).toContain("Đã gộp chọn lọc về nguồn");
    expect(text).toContain("Còn 1 thay đổi chưa gộp");
    expect((await store.load())[0]?.worktreeAppliedAt).toBeNull();
    expect((await store.load())[0]?.worktreeAppliedFiles).toEqual(["moi.txt"]);

    const sink2 = collect();
    const code2 = await runCli(
      ["apply-worktree", jobId, "--files", "data.txt"],
      deps,
      sink2.out,
    );
    expect(code2).toBe(0);
    expect(sink2.text()).toContain("đã gộp đủ mọi đường");
    expect((await store.load())[0]?.worktreeAppliedAt).not.toBeNull();
  });

  it("--files sai dạng / thiếu giá trị: mã 1 kèm lý do, không gộp gì cả", async () => {
    const { deps, store } = makeApplyDeps();
    const jobId = await seedAppliedCandidate(deps, store);

    const bad = collect();
    expect(
      await runCli(
        ["apply-worktree", jobId, "--files", "../evil.txt"],
        deps,
        bad.out,
      ),
    ).toBe(1);
    expect(bad.text()).toContain("thoát khỏi cây");

    const unknownPath = collect();
    expect(
      await runCli(
        ["apply-worktree", jobId, "--files", "khong-co.txt"],
        deps,
        unknownPath.out,
      ),
    ).toBe(1);
    expect(unknownPath.text()).toContain("không có trong bảng kê");

    const missing = collect();
    expect(
      await runCli(["apply-worktree", jobId, "--files"], deps, missing.out),
    ).toBe(1);
    expect(missing.text()).toContain("Thiếu giá trị cho --files");

    expect((await store.load())[0]?.worktreeAppliedAt).toBeNull();
    expect((await store.load())[0]?.worktreeAppliedFiles).toEqual([]);
  });
});

describe("CLI — cảnh báo dòng cụt nhật ký ở lệnh verify (cải tiến 20)", () => {
  /** Nhật ký giả có dòng cuối bị cụt: các mục còn lại nguyên vẹn. */
  class TruncatedJournal extends MemJournal {
    readWarning(): string | null {
      return "dòng 3 (dòng cuối) của nhật ký bị CỤT do ghi dở — đoạn cụt đã bị bỏ qua khi đọc. Đây KHÔNG phải gãy chuỗi băm: các mục còn lại vẫn nguyên vẹn.";
    }
  }

  it("verify in CẢNH BÁO dòng cụt RIÊNG, rồi vẫn kết luận chuỗi NGUYÊN VẸN và mã 0", async () => {
    const journal = new TruncatedJournal();
    journal.entries.push(
      { at: "t1", event: "a", jobId: null, message: "1" },
      { at: "t2", event: "b", jobId: null, message: "2" },
    );
    const deps = makeDeps(journal);
    const run = collect();
    const code = await runCli(["verify"], deps, run.out);
    expect(code).toBe(0);
    expect(run.text()).toContain("CẢNH BÁO ĐỌC NHẬT KÝ");
    expect(run.text()).toContain("CỤT do ghi dở");
    expect(run.text()).toContain("NGUYÊN VẸN");
  });

  it("lỗi hạ tầng ném ra từ một lệnh (nhật ký hỏng giữa file) được in thành thông điệp rõ ràng + mã 1, không sập tiến trình", async () => {
    class CorruptJournal extends MemJournal {
      override async all(): Promise<JournalEntry[]> {
        throw new Error(
          "Dòng 2 của nhật ký journal.jsonl không phải JSON hợp lệ — nhật ký HỎNG Ở GIỮA file",
        );
      }
    }
    const deps = makeDeps(new CorruptJournal());
    const run = collect();
    const code = await runCli(["verify"], deps, run.out);
    expect(code).toBe(1);
    expect(run.text()).toContain("Lỗi:");
    expect(run.text()).toContain("HỎNG Ở GIỮA file");
  });
});

describe("CLI — lệnh status hiện bản đầu ra đã lọc cho agent (cải tiến 25)", () => {
  // Đầu ra `git log` GIẢ (repo demo-app, hash + email bịa) — bộ lọc
  // nén còn một dòng mỗi commit nên agentOutput khác hẳn output.
  const GIT_LOG_OUTPUT = Array.from({ length: 12 }, (_, i) =>
    [
      `commit ${String(i).padStart(4, "0")}abcdef0123456789abcdef0123456789`,
      "Author: Demo Dev <dev@example.invalid>",
      "Date:   Sat Nov 28 10:00:00 2026 +0900",
      "",
      `    demo commit number ${i + 1}`,
      "",
      "    Body text that an agent does not need to read.",
      "",
    ].join("\n"),
  ).join("\n");

  class GitLogWorker implements WorkerRunner {
    async run(): Promise<WorkerResult> {
      return { ok: true, exitCode: 0, output: GIT_LOG_OUTPUT };
    }
  }

  class EchoWorker implements WorkerRunner {
    async run(job: Job): Promise<WorkerResult> {
      return { ok: true, exitCode: 0, output: `echo: ${job.commandLine}` };
    }
  }

  function makeDepsWithWorkers(): CliDeps {
    const journal = new MemJournal();
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const stop: StopSignal = { isStopped: async () => false };
    const kernel = new Kernel({
      store: new MemStore(),
      journal,
      stopSignal: stop,
      workers: { shell: new GitLogWorker(), mock: new EchoWorker() },
      clock: fixedClock,
      idGen,
      sleeper: noSleep,
      config: defaultPolicyConfig,
    });
    const hasher: Hasher = { sha256: (text: string) => `h-${text.length}` };
    return {
      kernel,
      journal,
      hasher,
      config: defaultPolicyConfig,
      isStopped: async () => false,
      engageStop: async () => {},
      releaseStop: async () => {},
      dashboardToken: null,
    };
  }

  it("việc có bản đã lọc khác bản thô: status hiện dòng 'đầu ra cho agent (đã lọc)' kèm số byte tiết kiệm", async () => {
    const deps = makeDepsWithWorkers();
    await deps.kernel.enqueue({
      title: "Xem lịch sử demo",
      kind: "shell",
      commandLine: "git log",
    });
    await deps.kernel.runHeartbeat(1);
    const run = collect();
    const code = await runCli(["status"], deps, run.out);
    expect(code).toBe(0);
    const text = run.text();
    expect(text).toContain("đầu ra cho agent (đã lọc):");
    expect(text).toContain("tiết kiệm");
    // Số byte tiết kiệm khớp hai bản đang lưu trong hồ sơ việc.
    const [job] = await deps.kernel.listJobs();
    const rawBytes = new TextEncoder().encode(job?.output ?? "").length;
    const agentBytes = new TextEncoder().encode(job?.agentOutput ?? "")
      .length;
    expect(agentBytes).toBeLessThan(rawBytes);
    expect(text).toContain(
      `tiết kiệm ${rawBytes - agentBytes} byte so với bản thô: ${rawBytes} → ${agentBytes} byte`,
    );
  });

  it("việc có hai bản bằng nhau (đầu ra không nén được): status KHÔNG hiện dòng đã lọc", async () => {
    const deps = makeDepsWithWorkers();
    await deps.kernel.enqueue({
      title: "Việc thường",
      kind: "mock",
      commandLine: "echo xin chào",
    });
    await deps.kernel.runHeartbeat(1);
    const run = collect();
    const code = await runCli(["status"], deps, run.out);
    expect(code).toBe(0);
    expect(run.text()).toContain("đầu ra:");
    expect(run.text()).not.toContain("đầu ra cho agent");
  });
});

describe("CLI — lệnh status hiện dòng ngữ cảnh đã tiêm (cải tiến 31)", () => {
  function doneEntryWithInjection(
    jobId: string,
    metrics: Record<string, unknown>,
  ): JournalEntry {
    return {
      at: "2026-11-28T01:00:00.000Z",
      event: "job.done",
      jobId,
      message: "Hoàn thành (mã thoát 0).",
      metrics: {
        durationMs: 100,
        exitCode: 0,
        signal: null,
        cpuMs: 10,
        peakMemoryBytes: 1024,
        ...metrics,
      } as JournalEntry["metrics"],
    };
  }

  it("(d) lần chạy gần nhất tiêm cả hai phía: status hiện 'ngữ cảnh đã tiêm: X byte (phụ thuộc) + Y byte (bộ nhớ)'", async () => {
    const journal = new MemJournal();
    const deps = makeDeps(journal);
    const job = await deps.kernel.enqueue({
      title: "Việc agent có tiêm",
      kind: "agent",
      commandLine: "Làm việc đi",
    });
    journal.entries.push(
      doneEntryWithInjection(job.id, {
        injectedContextBytes: 3_000,
        injectedMemoryBytes: 500,
      }),
    );
    const run = collect();
    expect(await runCli(["status"], deps, run.out)).toBe(0);
    expect(run.text()).toContain(
      "ngữ cảnh đã tiêm: 3000 byte (phụ thuộc) + 500 byte (bộ nhớ)",
    );
  });

  it("(d) chỉ tiêm một phía: dòng chỉ nêu phía đó", async () => {
    const journal = new MemJournal();
    const deps = makeDeps(journal);
    const job = await deps.kernel.enqueue({
      title: "Việc chỉ tiêm phụ thuộc",
      kind: "agent",
      commandLine: "Làm việc đi",
    });
    journal.entries.push(
      doneEntryWithInjection(job.id, { injectedContextBytes: 123 }),
    );
    const run = collect();
    expect(await runCli(["status"], deps, run.out)).toBe(0);
    expect(run.text()).toContain("ngữ cảnh đã tiêm: 123 byte (phụ thuộc)");
    expect(run.text()).not.toContain("(bộ nhớ)");
  });

  it("(d) việc không tiêm: status KHÔNG có dòng ngữ cảnh đã tiêm", async () => {
    const journal = new MemJournal();
    const deps = makeDeps(journal);
    const job = await deps.kernel.enqueue({
      title: "Việc thường",
      kind: "mock",
      commandLine: "echo thường",
    });
    journal.entries.push(doneEntryWithInjection(job.id, {}));
    const run = collect();
    expect(await runCli(["status"], deps, run.out)).toBe(0);
    expect(run.text()).toContain("Việc thường");
    expect(run.text()).not.toContain("ngữ cảnh đã tiêm");
  });
});

describe("CLI — bước kiểm chứng: add --verify + dòng trạng thái ở status (cải tiến 27)", () => {
  // Worker việc giả: luôn thành công. Bộ chạy kiểm chứng giả: đạt
  // trừ khi lệnh kiểm chứng chứa chữ "truot" thì trượt (thoát 1).
  class PassWorker implements WorkerRunner {
    async run(job: Job): Promise<WorkerResult> {
      return {
        ok: true,
        exitCode: 0,
        output: `cli-fake: đã chạy "${job.commandLine}".`,
      };
    }
  }
  class ScriptedVerifyWorker implements WorkerRunner {
    async run(job: Job, input?: WorkerRunInput): Promise<WorkerResult> {
      void input;
      return job.commandLine.includes("truot")
        ? { ok: false, exitCode: 1, output: "cli-verify: trượt." }
        : { ok: true, exitCode: 0, output: "cli-verify: đạt." };
    }
  }

  function makeVerifyDeps(journal: MemJournal): CliDeps {
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const stop: StopSignal = { isStopped: async () => false };
    const worker = new PassWorker();
    const kernel = new Kernel({
      store: new MemStore(),
      journal,
      stopSignal: stop,
      workers: { shell: worker, mock: worker },
      verifyWorker: new ScriptedVerifyWorker(),
      clock: fixedClock,
      idGen,
      sleeper: noSleep,
      config: defaultPolicyConfig,
    });
    const hasher: Hasher = { sha256: (text: string) => `h-${text.length}` };
    return {
      kernel,
      journal,
      hasher,
      config: defaultPolicyConfig,
      isStopped: async () => false,
      engageStop: async () => {},
      releaseStop: async () => {},
      dashboardToken: null,
    };
  }

  it("add --verify lưu lệnh kiểm chứng; status hiện ĐẠT cho việc đạt và TRƯỢT cho việc trượt", async () => {
    const journal = new MemJournal();
    const deps = makeVerifyDeps(journal);
    const sink = collect();
    expect(
      await runCli(
        [
          "add",
          "--title",
          "Việc CLI kiểm chứng đạt",
          "--kind",
          "shell",
          "--cmd",
          "tao du lieu gia",
          "--verify",
          "grep -q ok",
        ],
        deps,
        sink.out,
      ),
    ).toBe(0);
    expect(
      await runCli(
        [
          "add",
          "--title",
          "Việc CLI kiểm chứng trượt",
          "--kind",
          "shell",
          "--cmd",
          "tao du lieu gia",
          "--verify",
          "lenh-truot",
        ],
        deps,
        sink.out,
      ),
    ).toBe(0);

    const jobs = await deps.kernel.listJobs();
    expect(jobs[0]?.verifyCommand).toBe("grep -q ok");
    expect(jobs[1]?.verifyCommand).toBe("lenh-truot");

    const runSink = collect();
    expect(await runCli(["run", "--cycles", "3"], deps, runSink.out)).toBe(0);
    const after = await deps.kernel.listJobs();
    expect(after[0]?.status).toBe("done");
    expect(after[0]?.verified).toBe(true);
    expect(after[1]?.status).toBe("failed");
    expect(after[1]?.verified).toBe(false);

    const statusSink = collect();
    expect(await runCli(["status"], deps, statusSink.out)).toBe(0);
    expect(statusSink.text()).toContain("kiểm chứng: ĐẠT");
    expect(statusSink.text()).toContain("kiểm chứng: TRƯỢT");
  });

  it("việc không đặt --verify: status không hiện dòng kiểm chứng nào", async () => {
    const journal = new MemJournal();
    const deps = makeVerifyDeps(journal);
    const sink = collect();
    await runCli(
      [
        "add",
        "--title",
        "Việc CLI thường",
        "--kind",
        "shell",
        "--cmd",
        "date",
      ],
      deps,
      sink.out,
    );
    const runSink = collect();
    await runCli(["run", "--cycles", "1"], deps, runSink.out);
    const statusSink = collect();
    await runCli(["status"], deps, statusSink.out);
    expect(statusSink.text()).not.toContain("kiểm chứng:");
  });
});

describe("CLI — lịch cron: add --cron + nhãn ở list (cải tiến 46)", () => {
  it("add --cron lưu biểu thức đã chuẩn hoá; list hiện lịch cron + lần chạy tiếp", async () => {
    const journal = new MemJournal();
    const deps = makeDeps(journal);
    const sink = collect();
    // Đồng hồ giả chốt ở Thứ bảy 2026-11-28T00:00Z: biểu thức giờ
    // hành chính Thứ hai–Thứ sáu → lần đầu là Thứ hai 30/11 09:00Z.
    expect(
      await runCli(
        [
          "add",
          "--title",
          "Việc giờ hành chính",
          "--kind",
          "shell",
          "--cmd",
          "date",
          "--cron",
          "*/15 9-17 * * 1-5",
        ],
        deps,
        sink.out,
      ),
    ).toBe(0);
    const jobs = await deps.kernel.listJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.cronExpr).toBe("*/15 9-17 * * 1-5");
    expect(jobs[0]?.nextRunAt).toBe("2026-11-30T09:00:00.000Z");

    const listSink = collect();
    expect(await runCli(["list"], deps, listSink.out)).toBe(0);
    expect(listSink.text()).toContain(
      'lịch cron "*/15 9-17 * * 1-5", chạy tiếp: 2026-11-30T09:00:00.000Z',
    );
  });

  it("add --cron sai bị từ chối ngay tại CLI với lỗi nêu rõ trường sai, không lọt việc nào", async () => {
    const journal = new MemJournal();
    const deps = makeDeps(journal);
    const sink = collect();
    expect(
      await runCli(
        [
          "add",
          "--title",
          "Việc cron sai",
          "--kind",
          "shell",
          "--cmd",
          "date",
          "--cron",
          "61 * * * *",
        ],
        deps,
        sink.out,
      ),
    ).toBe(1);
    expect(sink.text()).toContain("trường phút (trường 1)");
    expect(await deps.kernel.listJobs()).toHaveLength(0);
  });

  it("add --cron trùng với --daily là xung đột lịch, bị chặn ngay tại CLI", async () => {
    const journal = new MemJournal();
    const deps = makeDeps(journal);
    const sink = collect();
    expect(
      await runCli(
        [
          "add",
          "--title",
          "Việc trùng lịch",
          "--kind",
          "shell",
          "--cmd",
          "date",
          "--cron",
          "0 9 * * *",
          "--daily",
          "09:00",
        ],
        deps,
        sink.out,
      ),
    ).toBe(1);
    expect(sink.text()).toContain("Xung đột lịch");
    expect(await deps.kernel.listJobs()).toHaveLength(0);
  });
});

describe("CLI — lệnh memory: kho bộ nhớ dự án (cải tiến 28)", () => {
  /** Kho nhớ giả trong bộ nhớ cho đường CLI (ui không import infra). */
  class MemMemoryStore implements MemoryStore {
    entries: MemoryEntry[] = [];
    async list(): Promise<MemoryEntry[]> {
      return [...this.entries];
    }
    async append(entry: MemoryEntry): Promise<void> {
      this.entries.push(entry);
    }
    async remove(id: string): Promise<MemoryEntry | null> {
      const index = this.entries.findIndex(
        (entry) => memoryEntryId(entry) === id,
      );
      if (index < 0) {
        return null;
      }
      const [removed] = this.entries.splice(index, 1);
      return removed ?? null;
    }
  }

  function makeMemoryDeps() {
    const journal = new MemJournal();
    const memoryStore = new MemMemoryStore();
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const stop: StopSignal = { isStopped: async () => false };
    const kernel = new Kernel({
      store: new MemStore(),
      journal,
      stopSignal: stop,
      workers: {},
      clock: fixedClock,
      idGen,
      sleeper: noSleep,
      config: defaultPolicyConfig,
      memoryStore,
    });
    const hasher: Hasher = { sha256: (text: string) => `h-${text.length}` };
    const deps: CliDeps = {
      kernel,
      journal,
      hasher,
      config: defaultPolicyConfig,
      isStopped: async () => false,
      engageStop: async () => {},
      releaseStop: async () => {},
      dashboardToken: null,
    };
    return { deps, memoryStore, journal };
  }

  it("(f) add → list thấy mục với nguồn cli; search khớp từ khoá trong nội dung, không phân biệt hoa thường", async () => {
    const { deps, memoryStore } = makeMemoryDeps();
    const addOut = collect();
    const addCode = await runCli(
      [
        "memory",
        "add",
        "deploy demo-app",
        "Luôn kiểm chứng trước khi phát hành bản demo.",
      ],
      deps,
      addOut.out,
    );
    expect(addCode).toBe(0);
    expect(addOut.text()).toContain("Đã thêm mục nhớ");
    expect(memoryStore.entries).toHaveLength(1);
    expect(memoryStore.entries[0]?.source).toBe("cli");

    const listOut = collect();
    const listCode = await runCli(["memory", "list"], deps, listOut.out);
    expect(listCode).toBe(0);
    expect(listOut.text()).toContain("1 mục");
    expect(listOut.text()).toContain("[deploy demo-app]");
    expect(listOut.text()).toContain("nguồn: cli");

    const searchOut = collect();
    const searchCode = await runCli(
      ["memory", "search", "KIỂM CHỨNG"],
      deps,
      searchOut.out,
    );
    expect(searchCode).toBe(0);
    expect(searchOut.text()).toContain("1 mục nhớ khớp");

    const missOut = collect();
    const missCode = await runCli(
      ["memory", "search", "không-có-đâu"],
      deps,
      missOut.out,
    );
    expect(missCode).toBe(0);
    expect(missOut.text()).toContain("Không có mục nhớ nào khớp");
  });

  it("(f) list trên kho trống báo trống; add thiếu tham số và lệnh con lạ đều mã 1", async () => {
    const { deps } = makeMemoryDeps();
    const listOut = collect();
    expect(await runCli(["memory", "list"], deps, listOut.out)).toBe(0);
    expect(listOut.text()).toContain("Kho bộ nhớ dự án trống");

    const shortOut = collect();
    expect(
      await runCli(["memory", "add", "chỉ-một-phía"], deps, shortOut.out),
    ).toBe(1);
    expect(shortOut.text()).toContain("Thiếu tham số");

    const weirdOut = collect();
    expect(await runCli(["memory", "xoá"], deps, weirdOut.out)).toBe(1);
    expect(weirdOut.text()).toContain("Không rõ lệnh con");
  });

  it("(f) add nội dung quá trần 1000 ký tự → mã 1 kèm lý do trần, kho không đổi", async () => {
    const { deps, memoryStore } = makeMemoryDeps();
    const out = collect();
    const code = await runCli(
      ["memory", "add", "mục dài", "z".repeat(1001)],
      deps,
      out.out,
    );
    expect(code).toBe(1);
    expect(out.text()).toContain("Không thêm được mục nhớ");
    expect(out.text()).toContain("1000");
    expect(memoryStore.entries).toHaveLength(0);
  });

  it("(32) list hiện ĐỊNH DANH (id) của từng mục; remove theo id đó → mã 0, mục biến khỏi kho + sự kiện memory.removed", async () => {
    const { deps, memoryStore, journal } = makeMemoryDeps();
    await runCli(
      ["memory", "add", "deploy demo-app", "Luôn kiểm chứng trước khi phát hành."],
      deps,
      collect().out,
    );
    await runCli(
      ["memory", "add", "staging", "Staging ở https://staging.example.invalid"],
      deps,
      collect().out,
    );
    expect(memoryStore.entries).toHaveLength(2);
    const first = memoryStore.entries[0] as MemoryEntry;
    const firstId = memoryEntryId(first);

    const listOut = collect();
    expect(await runCli(["memory", "list"], deps, listOut.out)).toBe(0);
    expect(listOut.text()).toContain(`id: ${firstId}`);
    expect(listOut.text()).toContain(
      `id: ${memoryEntryId(memoryStore.entries[1] as MemoryEntry)}`,
    );

    const removeOut = collect();
    const removeCode = await runCli(
      ["memory", "remove", firstId],
      deps,
      removeOut.out,
    );
    expect(removeCode).toBe(0);
    expect(removeOut.text()).toContain("Đã xoá mục nhớ");
    expect(removeOut.text()).toContain("deploy demo-app");
    expect(memoryStore.entries).toHaveLength(1);
    expect(memoryStore.entries[0]?.topic).toBe("staging");
    expect(journal.entries.map((e) => e.event)).toContain("memory.removed");
  });

  it("(32) remove id không tồn tại → mã 1 kèm lý do, kho không đổi; remove thiếu id → mã 1 thiếu tham số", async () => {
    const { deps, memoryStore } = makeMemoryDeps();
    await runCli(
      ["memory", "add", "deploy demo-app", "Luôn kiểm chứng trước khi phát hành."],
      deps,
      collect().out,
    );
    const before = [...memoryStore.entries];

    const missOut = collect();
    const missCode = await runCli(
      ["memory", "remove", "0000000000000000"],
      deps,
      missOut.out,
    );
    expect(missCode).toBe(1);
    expect(missOut.text()).toContain("không có mục nào mang id");
    expect(memoryStore.entries).toEqual(before);

    const shortOut = collect();
    expect(await runCli(["memory", "remove"], deps, shortOut.out)).toBe(1);
    expect(shortOut.text()).toContain("Thiếu tham số");
    expect(memoryStore.entries).toEqual(before);
  });
});

describe("CLI — lệnh trace + mục token của stats: file vết OpenTelemetry (cải tiến 29)", () => {
  /** Kho vết giả trong bộ nhớ cho đường CLI (ui không import infra). */
  class MemTraceStore implements TraceStore {
    spans: TraceSpan[] = [];
    async list(): Promise<TraceSpan[]> {
      return [...this.spans];
    }
    async append(span: TraceSpan): Promise<void> {
      this.spans.push(span);
    }
  }

  /** Worker shell giả: "mock-fail" trong dòng lệnh thì thất bại. */
  class FakeShellWorker implements WorkerRunner {
    async run(job: Job): Promise<WorkerResult> {
      if (job.commandLine.includes("mock-fail")) {
        return { ok: false, exitCode: 1, output: "fake: thất bại giả." };
      }
      return { ok: true, exitCode: 0, output: "fake: xong." };
    }
  }

  /** Worker agent giả CÓ báo usage (model + token) qua kênh cấu trúc. */
  class UsageAgentWorker implements WorkerRunner {
    async run(): Promise<WorkerResult> {
      return {
        ok: true,
        exitCode: 0,
        output: "agent-fake: xong.",
        usage: { model: "model-gia-1", inputTokens: 120, outputTokens: 45 },
      };
    }
  }

  const tracingOn: PolicyConfig = { ...defaultPolicyConfig, tracing: true };

  function makeTraceDeps() {
    const journal = new MemJournal();
    const traceStore = new MemTraceStore();
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const stop: StopSignal = { isStopped: async () => false };
    const kernel = new Kernel({
      store: new MemStore(),
      journal,
      stopSignal: stop,
      workers: { shell: new FakeShellWorker(), agent: new UsageAgentWorker() },
      clock: fixedClock,
      idGen,
      sleeper: noSleep,
      config: tracingOn,
      traceStore,
    });
    const hasher: Hasher = { sha256: (text: string) => `h-${text.length}` };
    const deps: CliDeps = {
      kernel,
      journal,
      hasher,
      config: tracingOn,
      isStopped: async () => false,
      engageStop: async () => {},
      releaseStop: async () => {},
      dashboardToken: null,
    };
    return { deps, traceStore, kernel };
  }

  it("(d) trace in dòng thời gian của việc: span + thời lượng + trạng thái; agent kèm model + token, shell không token", async () => {
    const { deps, kernel } = makeTraceDeps();
    const agentJob = await kernel.enqueue({
      title: "Việc agent giả",
      kind: "agent",
      commandLine: "prompt giả",
    });
    const shellJob = await kernel.enqueue({
      title: "Việc shell giả",
      kind: "shell",
      commandLine: "echo gia",
    });
    await kernel.runHeartbeat(1);

    const agentOut = collect();
    const agentCode = await runCli(["trace", agentJob.id], deps, agentOut.out);
    expect(agentCode).toBe(0);
    expect(agentOut.text()).toContain("invoke_agent");
    expect(agentOut.text()).toContain("[ĐẠT]");
    expect(agentOut.text()).toContain("model model-gia-1");
    expect(agentOut.text()).toContain("token vào 120, ra 45");
    expect(agentOut.text()).toContain("Lần chạy 1");

    const shellOut = collect();
    const shellCode = await runCli(["trace", shellJob.id], deps, shellOut.out);
    expect(shellCode).toBe(0);
    expect(shellOut.text()).toContain("execute_tool");
    expect(shellOut.text()).not.toContain("token vào");
  });

  it("(d) trace thiếu tham số → mã 1; id lạ → mã 0 kèm báo không có vết; việc có nhưng chưa có vết → nhắc công tắc tracing", async () => {
    const { deps, kernel } = makeTraceDeps();
    const shortOut = collect();
    expect(await runCli(["trace"], deps, shortOut.out)).toBe(1);
    expect(shortOut.text()).toContain("Thiếu tham số");

    const unknownOut = collect();
    expect(
      await runCli(["trace", "job-khong-co"], deps, unknownOut.out),
    ).toBe(0);
    expect(unknownOut.text()).toContain("Không tìm thấy việc này");

    const queued = await kernel.enqueue({
      title: "Việc chưa chạy",
      kind: "shell",
      commandLine: "echo chua-chay",
    });
    const noTraceOut = collect();
    expect(await runCli(["trace", queued.id], deps, noTraceOut.out)).toBe(0);
    expect(noTraceOut.text()).toContain("Chưa có vết nào");
    expect(noTraceOut.text()).toContain("tracing");
  });

  it("stats in mục TOKEN theo việc từ file vết: tổng kèm độ phủ (lần có báo / tổng lần có vết)", async () => {
    const { deps, kernel } = makeTraceDeps();
    await kernel.enqueue({
      title: "Việc agent giả",
      kind: "agent",
      commandLine: "prompt giả",
    });
    await kernel.enqueue({
      title: "Việc shell giả",
      kind: "shell",
      commandLine: "echo gia",
    });
    await kernel.runHeartbeat(1);

    const out = collect();
    const code = await runCli(["stats"], deps, out.out);
    expect(code).toBe(0);
    expect(out.text()).toContain("TOKEN theo việc (từ file vết tracing)");
    expect(out.text()).toContain("token vào 120, ra 45");
    expect(out.text()).toContain("TỔNG TOKEN: vào 120, ra 45");
    expect(out.text()).toContain("1/2 lần chạy có báo số");
  });

  it("stats khi file vết có span nhưng KHÔNG lần nào báo token: in câu trung thực 'không đo được', không in tổng 0 giả", async () => {
    const journal = new MemJournal();
    const traceStore = new MemTraceStore();
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const stop: StopSignal = { isStopped: async () => false };
    const kernel = new Kernel({
      store: new MemStore(),
      journal,
      stopSignal: stop,
      workers: { shell: new FakeShellWorker() },
      clock: fixedClock,
      idGen,
      sleeper: noSleep,
      config: tracingOn,
      traceStore,
    });
    const hasher: Hasher = { sha256: (text: string) => `h-${text.length}` };
    const deps: CliDeps = {
      kernel,
      journal,
      hasher,
      config: tracingOn,
      isStopped: async () => false,
      engageStop: async () => {},
      releaseStop: async () => {},
      dashboardToken: null,
    };
    await kernel.enqueue({
      title: "Việc shell giả",
      kind: "shell",
      commandLine: "echo gia",
    });
    await kernel.runHeartbeat(1);

    const out = collect();
    expect(await runCli(["stats"], deps, out.out)).toBe(0);
    expect(out.text()).toContain("Chưa có lần chạy nào báo số token");
    expect(out.text()).not.toContain("TỔNG TOKEN");
  });
});

describe("CLI — cờ xem phiên bản --version / -v / version (cải tiến 36)", () => {
  // Phiên bản kỳ vọng đọc từ package.json THẬT của gói — test
  // không chép cứng số nào, nên bump version là test tự theo.
  const expectedVersion = (
    JSON.parse(
      readFileSync(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "..",
          "..",
          "package.json",
        ),
        "utf8",
      ),
    ) as { version: string }
  ).version;

  it("packageVersion() đọc đúng trường version của package.json thật", () => {
    expect(packageVersion()).toBe(expectedVersion);
    expect(versionLine()).toBe(`${expectedVersion}\n`);
  });

  it.each([["--version"], ["-v"], ["version"]])(
    "%s in đúng một dòng phiên bản khớp package.json và thoát 0",
    async (flag) => {
      const deps = makeDeps(new MemJournal());
      const out = collect();
      expect(await runCli([flag], deps, out.out)).toBe(0);
      expect(out.text()).toBe(`${expectedVersion}\n`);
    },
  );

  it("chạy được với kho hoàn toàn trống (chưa init gì) và không đụng vào nhân/nhật ký", async () => {
    const journal = new MemJournal();
    const deps = makeDeps(journal);
    const out = collect();
    expect(await runCli(["--version"], deps, out.out)).toBe(0);
    expect(out.text()).toBe(`${expectedVersion}\n`);
    // Không việc nào được tạo, không sự kiện nào được ghi: xem
    // phiên bản không phải là một thao tác của OS.
    expect(await deps.kernel.listJobs()).toHaveLength(0);
    expect(journal.entries).toHaveLength(0);
  });

  it("isVersionRequest chỉ nhận diện ở vị trí đối số đầu tiên", () => {
    expect(isVersionRequest(["--version"])).toBe(true);
    expect(isVersionRequest(["-v"])).toBe(true);
    expect(isVersionRequest(["version"])).toBe(true);
    expect(isVersionRequest(["version", "--data", "x"])).toBe(true);
    expect(isVersionRequest([])).toBe(false);
    expect(isVersionRequest(["add", "--version"])).toBe(false);
    expect(isVersionRequest(["list", "-v"])).toBe(false);
    expect(isVersionRequest(["--data", "x", "--version"])).toBe(false);
  });

  it("--version sau lệnh con giữ nguyên ngữ nghĩa của lệnh con (không bị chặn thành phiên bản)", async () => {
    const deps = makeDeps(new MemJournal());
    // add --version: vẫn là add thiếu tham số như trước cải tiến.
    const outAdd = collect();
    expect(await runCli(["add", "--version"], deps, outAdd.out)).toBe(1);
    expect(outAdd.text()).toContain("Thiếu tham số");
    expect(outAdd.text()).not.toContain(expectedVersion);
    // list --version: list bỏ qua đối số lạ như trước, in hàng đợi.
    const outList = collect();
    expect(await runCli(["list", "--version"], deps, outList.out)).toBe(0);
    expect(outList.text()).toContain("Hàng đợi trống.");
  });

  it("help có dòng về --version/version và banner giữ nguyên", async () => {
    const deps = makeDeps(new MemJournal());
    const out = collect();
    expect(await runCli(["help"], deps, out.out)).toBe(0);
    expect(out.text()).toContain("--version | -v | version");
    expect(out.text()).toContain("AI OS v0.8 — hệ điều hành cho đội agent tự hành");
  });
});

describe("CLI — nhiều hàng đợi: add --queue / list / status (cải tiến 47)", () => {
  const config47: PolicyConfig = {
    ...defaultPolicyConfig,
    queues: {
      batch: { maxJobsPerCycle: 1, budgetPerCycle: 100 },
      urgent: { maxJobsPerCycle: 5, budgetPerCycle: 5 },
    },
  };

  function makeDeps47(journal: MemJournal): CliDeps {
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const stop: StopSignal = { isStopped: async () => false };
    const kernel = new Kernel({
      store: new MemStore(),
      journal,
      stopSignal: stop,
      workers: {},
      clock: fixedClock,
      idGen,
      sleeper: noSleep,
      config: config47,
    });
    const hasher: Hasher = { sha256: (text: string) => `h-${text.length}` };
    return {
      kernel,
      journal,
      hasher,
      config: config47,
      isStopped: async () => false,
      engageStop: async () => {},
      releaseStop: async () => {},
      dashboardToken: null,
    };
  }

  it("add --queue batch: việc vào đúng hàng đợi; thông điệp nạp hiện tên hàng đợi", async () => {
    const deps = makeDeps47(new MemJournal());
    const out = collect();
    expect(
      await runCli(
        ["add", "--title", "Việc lô", "--cmd", "echo lo", "--queue", "batch"],
        deps,
        out.out,
      ),
    ).toBe(0);
    expect(out.text()).toContain('hàng đợi "batch"');
    const jobs = await deps.kernel.listJobs();
    expect(jobs[0]?.queue).toBe("batch");
  });

  it("add không có --queue: việc vào hàng đợi mặc định, thông điệp không nhắc hàng đợi", async () => {
    const deps = makeDeps47(new MemJournal());
    const out = collect();
    expect(
      await runCli(
        ["add", "--title", "Việc thường", "--cmd", "echo thuong"],
        deps,
        out.out,
      ),
    ).toBe(0);
    expect(out.text()).not.toContain("hàng đợi");
    const jobs = await deps.kernel.listJobs();
    expect(jobs[0]?.queue).toBe("default");
  });

  it("add --queue vào hàng đợi chưa khai báo: thoát 1 với lỗi rõ ràng, không tạo việc", async () => {
    const deps = makeDeps47(new MemJournal());
    const out = collect();
    expect(
      await runCli(
        ["add", "--title", "Việc mồ côi", "--cmd", "echo x", "--queue", "ghost"],
        deps,
        out.out,
      ),
    ).toBe(1);
    expect(out.text()).toContain('hàng đợi "ghost" chưa được khai báo');
    expect(await deps.kernel.listJobs()).toHaveLength(0);
  });

  it("list: việc ở hàng đợi có tên hiện nhãn hàng đợi; việc ở \"default\" giữ nguyên dòng như trước", async () => {
    const deps = makeDeps47(new MemJournal());
    await deps.kernel.enqueue({
      title: "Việc lô",
      kind: "mock",
      commandLine: "echo lo",
      queue: "batch",
    });
    await deps.kernel.enqueue({
      title: "Việc thường",
      kind: "mock",
      commandLine: "echo thuong",
    });
    const out = collect();
    expect(await runCli(["list"], deps, out.out)).toBe(0);
    const lines = out.text().split("\n");
    const batchLine = lines.find((l) => l.includes("Việc lô"));
    const defaultLine = lines.find((l) => l.includes("Việc thường"));
    expect(batchLine).toContain("hàng đợi: batch");
    expect(defaultLine).not.toContain("hàng đợi:");
  });

  it("status: có mục thống kê theo hàng đợi kèm trần hiệu lực khi cấu hình có nhiều hàng đợi", async () => {
    const deps = makeDeps47(new MemJournal());
    await deps.kernel.enqueue({
      title: "Việc lô",
      kind: "mock",
      commandLine: "echo lo",
      queue: "batch",
    });
    await deps.kernel.enqueue({
      title: "Việc thường",
      kind: "mock",
      commandLine: "echo thuong",
    });
    const out = collect();
    expect(await runCli(["status"], deps, out.out)).toBe(0);
    expect(out.text()).toContain("Thống kê theo hàng đợi:");
    expect(out.text()).toContain('hàng đợi "batch": tổng 1 việc');
    expect(out.text()).toContain("trần mỗi chu kỳ: tối đa 1 việc, ngân sách 100");
    expect(out.text()).toContain('hàng đợi "urgent": tổng 0 việc');
    // Dòng chi tiết việc cũng ghi hàng đợi cho việc ngoài mặc định:
    expect(out.text()).toContain("    hàng đợi: batch");
  });

  it("status với cấu hình một hàng đợi (mặc định): KHÔNG có mục thống kê theo hàng đợi — đầu ra như trước", async () => {
    const deps = makeDeps(new MemJournal());
    await deps.kernel.enqueue({
      title: "Việc thường",
      kind: "mock",
      commandLine: "echo thuong",
    });
    const out = collect();
    expect(await runCli(["status"], deps, out.out)).toBe(0);
    expect(out.text()).not.toContain("Thống kê theo hàng đợi:");
  });

  it("help có mô tả --queue", async () => {
    const deps = makeDeps(new MemJournal());
    const out = collect();
    expect(await runCli(["help"], deps, out.out)).toBe(0);
    expect(out.text()).toContain("--queue <tên>");
  });
});
