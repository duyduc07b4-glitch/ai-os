// Test GỘP WORKTREE VỀ NGUỒN (cải tiến 19): bảng kê ghi căn cứ
// phía nguồn, bản chụp nội dung sau khi bản sao bị dọn, lệnh gộp
// của chủ (Kernel.applyWorktree) với kiểm chứng xung đột
// all-or-nothing, dry-run, chống gộp lần hai, tệp quá ngưỡng băm
// không gộp được, bảng kê cũ thiếu băm nguồn bị từ chối, và chuỗi
// băm nhật ký vẫn nguyên vẹn với loại sự kiện mới.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job } from "../domain/job.js";
import { verifyChain } from "../domain/journalChain.js";
import { Kernel } from "../domain/kernel.js";
import type {
  Clock,
  IdGen,
  Journal,
  JournalEntry,
  JobStore,
  Sleeper,
  StopSignal,
} from "../domain/ports.js";
import { defaultPolicyConfig } from "../domain/policy.js";
import { FileJobStore } from "./fileJobStore.js";
import { FileJournal } from "./fileJournal.js";
import {
  copyWorktreeTree,
  diffWorktreeTrees,
  FileWorktreeApplier,
  FileWorktreeInventory,
  worktreeCopyDir,
  worktreeSnapshotDir,
} from "./fileWorktree.js";
import { Sha256Hasher } from "./sha256Hasher.js";
import { ShellWorker } from "./shellWorker.js";
import { SandboxWorkerEnvironment } from "./workerEnvironment.js";

function sha256Of(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Dựng một cây nguồn mẫu: 2 file thường (1 ở thư mục con) + 1 liên kết mềm. */
async function makeSource(root: string): Promise<string> {
  const source = join(root, "du-an");
  await mkdir(join(source, "sub"), { recursive: true });
  await writeFile(join(source, "data.txt"), "noi-dung-goc", "utf8");
  await writeFile(join(source, "sub", "code.txt"), "code-v1", "utf8");
  await symlink("data.txt", join(source, "link.txt"));
  return source;
}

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

class MemStop implements StopSignal {
  async isStopped(): Promise<boolean> {
    return false;
  }
}

const fixedClock: Clock = { nowIso: () => "2026-11-28T00:00:00.000Z" };
const noSleep: Sleeper = { sleep: async () => {} };

function sequentialIds(prefix: string): IdGen {
  let n = 0;
  return {
    next: () => {
      n += 1;
      return `${prefix}-${n}`;
    },
  };
}

describe("diffWorktreeTrees — bảng kê ghi căn cứ PHÍA NGUỒN cho lệnh gộp", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ai-os-wta-diff-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("sửa/xoá file thường: sourceSha256 là băm ở NGUỒN; liên kết mềm: ghi đích hai phía", async () => {
    const source = await makeSource(root);
    const copy = join(root, "ban-sao");
    await copyWorktreeTree(source, copy);
    await writeFile(join(copy, "data.txt"), "noi-dung-moi", "utf8");
    await rm(join(copy, "sub", "code.txt"));
    await rm(join(copy, "link.txt"));
    await symlink("sub/code.txt", join(copy, "link.txt"));
    await symlink("data.txt", join(copy, "link-moi.txt"));

    const changes = await diffWorktreeTrees(source, copy);
    const byPath = new Map(changes.map((c) => [c.path, c]));

    expect(byPath.get("data.txt")).toEqual({
      path: "data.txt",
      kind: "modified",
      sizeBytes: Buffer.byteLength("noi-dung-moi"),
      sha256: sha256Of("noi-dung-moi"),
      sourceSha256: sha256Of("noi-dung-goc"),
      linkTarget: null,
      sourceLinkTarget: null,
      oversized: false,
    });
    expect(byPath.get("sub/code.txt")).toEqual({
      path: "sub/code.txt",
      kind: "deleted",
      sizeBytes: Buffer.byteLength("code-v1"),
      sha256: null,
      sourceSha256: sha256Of("code-v1"),
      linkTarget: null,
      sourceLinkTarget: null,
      oversized: false,
    });
    expect(byPath.get("link.txt")).toEqual({
      path: "link.txt",
      kind: "modified",
      sizeBytes: null,
      sha256: null,
      sourceSha256: null,
      linkTarget: "sub/code.txt",
      sourceLinkTarget: "data.txt",
      oversized: false,
    });
    expect(byPath.get("link-moi.txt")).toEqual({
      path: "link-moi.txt",
      kind: "added",
      sizeBytes: null,
      sha256: null,
      sourceSha256: null,
      linkTarget: "data.txt",
      sourceLinkTarget: null,
      oversized: false,
    });
  });
});

describe("Nhân + gộp worktree — đầu-cuối bằng worker shell thật", () => {
  let root: string;
  let source: string;
  let sandboxRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ai-os-wta-e2e-"));
    source = await makeSource(root);
    dataDir = join(root, "os-data");
    sandboxRoot = join(dataDir, "sandbox");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function makeKernel(
    store: JobStore,
    journal: Journal,
    options?: { maxHashBytes?: number },
  ): Kernel {
    return new Kernel({
      store,
      journal,
      stopSignal: new MemStop(),
      workers: {
        shell: new ShellWorker(5000, {
          environment: new SandboxWorkerEnvironment(sandboxRoot, process.env, {
            dataDir,
          }),
          memoryLimitMb: 0,
        }),
      },
      clock: fixedClock,
      idGen: sequentialIds("job-wta"),
      sleeper: noSleep,
      config: defaultPolicyConfig,
      worktreeInventory: new FileWorktreeInventory(
        sandboxRoot,
        options?.maxHashBytes,
      ),
      worktreeApplier: new FileWorktreeApplier(
        sandboxRoot,
        options?.maxHashBytes,
      ),
    });
  }

  it("trọn vòng: chạy → bản chụp còn sau khi bản sao dọn → dry-run không đổi nguồn → gộp thật khớp đúng thay đổi, băm khớp, nhật ký nguyên vẹn", async () => {
    // Kho + nhật ký THẬT để kiểm chứng cả chuỗi băm với sự kiện mới.
    const store = new FileJobStore(join(dataDir, "queue.json"));
    const hasher = new Sha256Hasher();
    const journal = new FileJournal(join(dataDir, "journal.jsonl"), hasher);
    const kernel = makeKernel(store, journal);
    const job = await kernel.enqueue({
      title: "Việc đổi đủ kiểu rồi gộp",
      kind: "shell",
      commandLine:
        "printf 'code-v2' > sub/code.txt && printf 'tep-moi' > them.txt && rm data.txt && rm link.txt && ln -s sub/code.txt link.txt",
      worktreeSource: source,
    });
    await kernel.runCycle(1);

    const stored = (await store.load()).find((j) => j.id === job.id);
    expect(stored?.status).toBe("done");
    expect(
      stored?.worktreeChanges.map((c) => `${c.kind}:${c.path}`).sort(),
    ).toEqual([
      "added:them.txt",
      "deleted:data.txt",
      "modified:link.txt",
      "modified:sub/code.txt",
    ]);
    expect(stored?.worktreeAppliedAt).toBeNull();
    // Bản sao đã dọn, bản chụp còn — và giữ đúng nội dung sẽ gộp:
    expect(existsSync(worktreeCopyDir(sandboxRoot, job.id, 0))).toBe(false);
    const snapshotDir = worktreeSnapshotDir(sandboxRoot, job.id);
    await expect(
      readFile(join(snapshotDir, "sub", "code.txt"), "utf8"),
    ).resolves.toBe("code-v2");
    await expect(readFile(join(snapshotDir, "them.txt"), "utf8")).resolves.toBe(
      "tep-moi",
    );
    // Nguồn chưa hề bị đụng:
    await expect(readFile(join(source, "data.txt"), "utf8")).resolves.toBe(
      "noi-dung-goc",
    );

    // Dry-run: kế hoạch sẵn sàng toàn bộ, nguồn + hồ sơ không đổi.
    const dry = await kernel.applyWorktree(job.id, { dryRun: true });
    expect(dry.applied).toBe(false);
    expect(dry.entries.every((e) => e.status === "ready")).toBe(true);
    await expect(readFile(join(source, "sub", "code.txt"), "utf8")).resolves.toBe(
      "code-v1",
    );
    expect(
      (await store.load()).find((j) => j.id === job.id)?.worktreeAppliedAt,
    ).toBeNull();

    // Gộp thật:
    const outcome = await kernel.applyWorktree(job.id, { dryRun: false });
    expect(outcome.applied).toBe(true);
    expect(outcome.written).toBe(2);
    expect(outcome.symlinks).toBe(1);
    expect(outcome.deleted).toBe(1);
    // Nguồn khớp ĐÚNG thay đổi của việc, băm khớp:
    await expect(readFile(join(source, "sub", "code.txt"), "utf8")).resolves.toBe(
      "code-v2",
    );
    await expect(readFile(join(source, "them.txt"), "utf8")).resolves.toBe(
      "tep-moi",
    );
    expect(sha256Of(await readFile(join(source, "them.txt"), "utf8"))).toBe(
      stored?.worktreeChanges.find((c) => c.path === "them.txt")?.sha256,
    );
    expect(existsSync(join(source, "data.txt"))).toBe(false);
    await expect(readlink(join(source, "link.txt"))).resolves.toBe(
      "sub/code.txt",
    );
    // Hồ sơ đánh dấu đã gộp + sự kiện riêng + chuỗi băm nguyên vẹn:
    const after = (await store.load()).find((j) => j.id === job.id);
    expect(after?.worktreeAppliedAt).toBe("2026-11-28T00:00:00.000Z");
    const entries = await journal.all();
    expect(
      entries.some(
        (e) => e.event === "job.worktree.applied" && e.jobId === job.id,
      ),
    ).toBe(true);
    expect(verifyChain(entries, hasher).ok).toBe(true);

    // Gộp lần hai bị từ chối rõ ràng:
    await expect(
      kernel.applyWorktree(job.id, { dryRun: false }),
    ).rejects.toThrow(/ĐÃ được gộp/);
  });

  it("xung đột: nguồn bị đổi sau khi việc chạy → KHÔNG gộp gì cả, nguồn giữ nguyên cả phần không xung đột", async () => {
    const store = new MemStore();
    const journal = new MemJournal();
    const kernel = makeKernel(store, journal);
    const job = await kernel.enqueue({
      title: "Việc sẽ gặp xung đột",
      kind: "shell",
      commandLine: "printf 'cua-viec' > data.txt && printf 'moi' > them.txt",
      worktreeSource: source,
    });
    await kernel.runCycle(1);
    // Người khác (hoặc chính chủ) sửa nguồn sau khi việc chạy xong:
    await writeFile(join(source, "data.txt"), "bi-dong-vao", "utf8");

    const outcome = await kernel.applyWorktree(job.id, { dryRun: false });
    expect(outcome.applied).toBe(false);
    const conflict = outcome.entries.find((e) => e.change.path === "data.txt");
    expect(conflict?.status).toBe("conflict");
    expect(conflict?.reason).toContain("đã khác so với lúc việc chạy");
    // All-or-nothing: tệp thêm KHÔNG được ghi, tệp xung đột giữ nguyên:
    expect(existsSync(join(source, "them.txt"))).toBe(false);
    await expect(readFile(join(source, "data.txt"), "utf8")).resolves.toBe(
      "bi-dong-vao",
    );
    expect(
      (await store.load()).find((j) => j.id === job.id)?.worktreeAppliedAt,
    ).toBeNull();
    expect(
      journal.entries.some((e) => e.event === "job.worktree.apply.refused"),
    ).toBe(true);
  });

  it("xung đột phía xoá: tệp việc đã xoá trong bản sao bị ai đó xoá luôn ở nguồn → chặn gộp", async () => {
    const store = new MemStore();
    const kernel = makeKernel(store, new MemJournal());
    const job = await kernel.enqueue({
      title: "Việc xoá tệp",
      kind: "shell",
      commandLine: "rm data.txt && printf 'v2' > sub/code.txt",
      worktreeSource: source,
    });
    await kernel.runCycle(1);
    await rm(join(source, "data.txt"));

    const outcome = await kernel.applyWorktree(job.id, { dryRun: false });
    expect(outcome.applied).toBe(false);
    expect(
      outcome.entries.find((e) => e.change.path === "data.txt")?.status,
    ).toBe("conflict");
    // Tệp sửa cũng không được gộp (all-or-nothing):
    await expect(readFile(join(source, "sub", "code.txt"), "utf8")).resolves.toBe(
      "code-v1",
    );
  });

  it("tệp quá ngưỡng băm: bảng kê có dòng nhưng lệnh gộp báo rõ không gộp được", async () => {
    const store = new MemStore();
    const kernel = makeKernel(store, new MemJournal(), { maxHashBytes: 4 });
    const job = await kernel.enqueue({
      title: "Việc sửa tệp quá ngưỡng",
      kind: "shell",
      commandLine: "printf 'ngan-hon' > data.txt",
      worktreeSource: source,
    });
    await kernel.runCycle(1);
    const stored = (await store.load()).find((j) => j.id === job.id);
    expect(
      stored?.worktreeChanges.find((c) => c.path === "data.txt")?.oversized,
    ).toBe(true);

    const outcome = await kernel.applyWorktree(job.id, { dryRun: false });
    expect(outcome.applied).toBe(false);
    const entry = outcome.entries.find((e) => e.change.path === "data.txt");
    expect(entry?.status).toBe("unavailable");
    expect(entry?.reason).toContain("ngưỡng băm");
    await expect(readFile(join(source, "data.txt"), "utf8")).resolves.toBe(
      "noi-dung-goc",
    );
  });

  it("bảng kê CŨ thiếu băm phía nguồn: từ chối gộp mặc định, báo rõ không kiểm chứng được", async () => {
    const store = new MemStore();
    const kernel = makeKernel(store, new MemJournal());
    const job = await kernel.enqueue({
      title: "Việc bảng kê cũ",
      kind: "shell",
      commandLine: "printf 'cua-viec' > data.txt",
      worktreeSource: source,
    });
    await kernel.runCycle(1);
    // Giả lập hồ sơ do bản ai-os cũ ghi: xoá căn cứ phía nguồn.
    const jobs = await store.load();
    const stored = jobs.find((j) => j.id === job.id);
    if (!stored) {
      throw new Error("Phải có việc vừa chạy trong kho.");
    }
    stored.worktreeChanges = stored.worktreeChanges.map((change) => ({
      ...change,
      sourceSha256: null,
    }));
    await store.save(jobs);

    const outcome = await kernel.applyWorktree(job.id, { dryRun: false });
    expect(outcome.applied).toBe(false);
    const entry = outcome.entries.find((e) => e.change.path === "data.txt");
    expect(entry?.status).toBe("unavailable");
    expect(entry?.reason).toContain("không có băm phía nguồn");
    await expect(readFile(join(source, "data.txt"), "utf8")).resolves.toBe(
      "noi-dung-goc",
    );
  });

  it("từ chối ở mức hồ sơ: việc thường, việc chưa chạy, việc đang chạy, id lạ, nguồn đã biến mất", async () => {
    const store = new MemStore();
    const kernel = makeKernel(store, new MemJournal());

    await expect(
      kernel.applyWorktree("khong-co", { dryRun: false }),
    ).rejects.toThrow(/không tồn tại/);

    const plain = await kernel.enqueue({
      title: "Việc thường",
      kind: "mock",
      commandLine: "mock",
    });
    await expect(
      kernel.applyWorktree(plain.id, { dryRun: false }),
    ).rejects.toThrow(/không phải việc worktree/);

    const pending = await kernel.enqueue({
      title: "Việc worktree chưa chạy",
      kind: "shell",
      commandLine: "true",
      worktreeSource: source,
    });
    await expect(
      kernel.applyWorktree(pending.id, { dryRun: false }),
    ).rejects.toThrow(/chưa có bảng kê/);

    const job = await kernel.enqueue({
      title: "Việc sẽ giả đang chạy",
      kind: "shell",
      commandLine: "printf 'x' > data.txt",
      worktreeSource: source,
    });
    await kernel.runCycle(1);
    const jobs = await store.load();
    const stored = jobs.find((j) => j.id === job.id);
    if (!stored) {
      throw new Error("Phải có việc vừa chạy trong kho.");
    }
    stored.status = "running";
    await store.save(jobs);
    await expect(
      kernel.applyWorktree(job.id, { dryRun: false }),
    ).rejects.toThrow(/đang chạy/);
    stored.status = "done";
    await store.save(jobs);

    await rm(source, { recursive: true, force: true });
    await expect(
      kernel.applyWorktree(job.id, { dryRun: false }),
    ).rejects.toThrow(/không còn tồn tại/);
  });
});

describe("FileWorktreeApplier — an toàn đường dẫn", () => {
  it("đường dẫn trong bảng kê tràn ra ngoài nguồn → unavailable, không chạm vào đâu", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-os-wta-safe-"));
    try {
      const source = await makeSource(root);
      const sandboxRoot = join(root, "sandbox");
      const job: Job = {
        id: "job-tran",
        title: "Việc kê đường tràn",
        kind: "shell",
        commandLine: "true",
        verifyCommand: null,
        verified: null,
        cost: 1,
        priority: 0,
        maxRetries: 0,
        attempts: 0,
        timeoutMs: null,
        everyMs: null,
        runAt: null,
        dailyAt: null,
        weeklyDay: null,
        weeklyAt: null,
        monthlyDay: null,
        monthlyAt: null,
        cronExpr: null,
        queue: "default",
        nextRunAt: null,
        dependsOn: [],
        worktreeSource: source,
        worktreeChanges: [
          {
            path: "../evil.txt",
            kind: "added",
            sizeBytes: 3,
            sha256: sha256Of("acx"),
            sourceSha256: null,
            linkTarget: null,
            sourceLinkTarget: null,
            oversized: false,
          },
        ],
        worktreeAppliedAt: null,
        worktreeAppliedFiles: [],
        artifacts: [],
        status: "done",
        createdAt: "2026-11-28T00:00:00.000Z",
        startedAt: "2026-11-28T00:00:00.000Z",
        finishedAt: "2026-11-28T00:00:01.000Z",
        exitCode: 0,
        output: "",
        agentOutput: "",
        blockedReason: null,
      };
      const applier = new FileWorktreeApplier(sandboxRoot);
      const entries = await applier.plan(job);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.status).toBe("unavailable");
      expect(entries[0]?.reason).toContain("tràn ra ngoài");
      await expect(applier.apply(job)).rejects.toThrow(/Không gộp được/);
      expect(existsSync(join(root, "evil.txt"))).toBe(false);
      // lstat chỉ để chắc chắn cây nguồn còn nguyên:
      expect((await lstat(join(source, "data.txt"))).isFile()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Gộp worktree CHỌN LỌC theo file (cải tiến 35) — đầu-cuối", () => {
  let root: string;
  let source: string;
  let sandboxRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ai-os-wta-sel-"));
    source = await makeSource(root);
    dataDir = join(root, "os-data");
    sandboxRoot = join(dataDir, "sandbox");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function makeKernel(store: JobStore, journal: Journal): Kernel {
    return new Kernel({
      store,
      journal,
      stopSignal: new MemStop(),
      workers: {
        shell: new ShellWorker(5000, {
          environment: new SandboxWorkerEnvironment(sandboxRoot, process.env, {
            dataDir,
          }),
          memoryLimitMb: 0,
        }),
      },
      clock: fixedClock,
      idGen: sequentialIds("job-wtas"),
      sleeper: noSleep,
      config: defaultPolicyConfig,
      worktreeInventory: new FileWorktreeInventory(sandboxRoot),
      worktreeApplier: new FileWorktreeApplier(sandboxRoot),
    });
  }

  /** Việc đổi 3 đường: sửa data.txt, sửa sub/code.txt, thêm them.txt. */
  async function runThreeChangeJob(kernel: Kernel): Promise<string> {
    const job = await kernel.enqueue({
      title: "Việc đổi ba đường",
      kind: "shell",
      commandLine:
        "printf 'data-v2' > data.txt && printf 'code-v2' > sub/code.txt && printf 'tep-moi' > them.txt",
      worktreeSource: source,
    });
    await kernel.runCycle(1);
    return job.id;
  }

  it("(a) chỉ gộp file được chọn — file khác giữ nguyên ở nguồn; sự kiện ghi file đã gộp + số bỏ qua; gộp tiếp phần còn lại thì hoàn tất + đánh dấu", async () => {
    const store = new MemStore();
    const journal = new MemJournal();
    const kernel = makeKernel(store, journal);
    const jobId = await runThreeChangeJob(kernel);

    const outcome = await kernel.applyWorktree(jobId, {
      dryRun: false,
      files: ["data.txt"],
    });
    expect(outcome.applied).toBe(true);
    expect(outcome.selectedFiles).toEqual(["data.txt"]);
    expect(outcome.skippedChanges).toBe(2);
    expect(outcome.written).toBe(1);
    expect(outcome.deleted).toBe(0);
    // Chỉ data.txt đổi ở nguồn; hai thay đổi kia giữ nguyên:
    await expect(readFile(join(source, "data.txt"), "utf8")).resolves.toBe(
      "data-v2",
    );
    await expect(readFile(join(source, "sub", "code.txt"), "utf8")).resolves.toBe(
      "code-v1",
    );
    expect(existsSync(join(source, "them.txt"))).toBe(false);
    // Hồ sơ nhớ đường đã gộp nhưng CHƯA đánh dấu đã gộp toàn bộ:
    const mid = (await store.load()).find((j) => j.id === jobId);
    expect(mid?.worktreeAppliedFiles).toEqual(["data.txt"]);
    expect(mid?.worktreeAppliedAt).toBeNull();
    // Sự kiện gộp chọn lọc ghi rõ file đã gộp + số thay đổi bỏ qua:
    const appliedEvents = journal.entries.filter(
      (e) => e.event === "job.worktree.applied",
    );
    expect(appliedEvents).toHaveLength(1);
    expect(appliedEvents[0]?.message).toContain("CHỌN LỌC");
    expect(appliedEvents[0]?.message).toContain("các file đã gộp: data.txt");
    expect(appliedEvents[0]?.message).toContain("bỏ qua 2 thay đổi");

    // Chọn lại đúng đường đã gộp → lỗi rõ ràng, không phải xung đột giả:
    await expect(
      kernel.applyWorktree(jobId, { dryRun: false, files: ["data.txt"] }),
    ).rejects.toThrow(/ĐÃ được gộp về nguồn ở lần gộp chọn lọc trước/);

    // Gộp tiếp phần còn lại → phủ hết bảng kê → đánh dấu đã gộp:
    const rest = await kernel.applyWorktree(jobId, {
      dryRun: false,
      files: ["sub/code.txt", "them.txt"],
    });
    expect(rest.applied).toBe(true);
    expect(rest.selectedFiles).toEqual(["sub/code.txt", "them.txt"]);
    expect(rest.skippedChanges).toBe(0);
    expect(rest.job.worktreeAppliedAt).toBe("2026-11-28T00:00:00.000Z");
    await expect(readFile(join(source, "sub", "code.txt"), "utf8")).resolves.toBe(
      "code-v2",
    );
    await expect(readFile(join(source, "them.txt"), "utf8")).resolves.toBe(
      "tep-moi",
    );
    const doneEvents = journal.entries.filter(
      (e) => e.event === "job.worktree.applied",
    );
    expect(doneEvents).toHaveLength(2);
    expect(doneEvents[1]?.message).toContain("đã gộp đủ mọi đường");

    // Bảng kê đã gộp đủ → gộp nữa (dù toàn bộ hay chọn lọc) bị từ chối:
    await expect(
      kernel.applyWorktree(jobId, { dryRun: false }),
    ).rejects.toThrow(/ĐÃ được gộp/);
  });

  it("(a2) dry-run chọn lọc: kế hoạch chỉ gồm dòng được chọn, nguồn + hồ sơ không đổi", async () => {
    const store = new MemStore();
    const kernel = makeKernel(store, new MemJournal());
    const jobId = await runThreeChangeJob(kernel);

    const dry = await kernel.applyWorktree(jobId, {
      dryRun: true,
      files: ["them.txt"],
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.applied).toBe(false);
    expect(dry.entries.map((e) => e.change.path)).toEqual(["them.txt"]);
    expect(dry.selectedFiles).toEqual(["them.txt"]);
    expect(dry.skippedChanges).toBe(2);
    expect(existsSync(join(source, "them.txt"))).toBe(false);
    const stored = (await store.load()).find((j) => j.id === jobId);
    expect(stored?.worktreeAppliedFiles).toEqual([]);
    expect(stored?.worktreeAppliedAt).toBeNull();
  });

  it("(b) file được chọn bị xoá trong bản sao → bị xoá ở nguồn; file sửa không chọn giữ nguyên", async () => {
    const store = new MemStore();
    const kernel = makeKernel(store, new MemJournal());
    const job = await kernel.enqueue({
      title: "Việc xoá + sửa",
      kind: "shell",
      commandLine: "rm data.txt && printf 'code-v2' > sub/code.txt",
      worktreeSource: source,
    });
    await kernel.runCycle(1);

    const outcome = await kernel.applyWorktree(job.id, {
      dryRun: false,
      files: ["data.txt"],
    });
    expect(outcome.applied).toBe(true);
    expect(outcome.deleted).toBe(1);
    expect(outcome.written).toBe(0);
    expect(existsSync(join(source, "data.txt"))).toBe(false);
    await expect(readFile(join(source, "sub", "code.txt"), "utf8")).resolves.toBe(
      "code-v1",
    );
  });

  it("(c) xung đột ở file KHÔNG chọn không chặn; xung đột ở file ĐƯỢC chọn thì chặn, không gộp gì cả", async () => {
    const store = new MemStore();
    const journal = new MemJournal();
    const kernel = makeKernel(store, journal);
    const jobId = await runThreeChangeJob(kernel);
    // Ai đó sửa sub/code.txt ở nguồn sau khi việc chạy — file này
    // KHÔNG nằm trong danh sách chọn của lần gộp dưới đây:
    await writeFile(join(source, "sub", "code.txt"), "bi-dong-vao", "utf8");

    const outcome = await kernel.applyWorktree(jobId, {
      dryRun: false,
      files: ["data.txt"],
    });
    expect(outcome.applied).toBe(true);
    await expect(readFile(join(source, "data.txt"), "utf8")).resolves.toBe(
      "data-v2",
    );
    // File xung đột không chọn giữ nguyên nội dung của người kia:
    await expect(readFile(join(source, "sub", "code.txt"), "utf8")).resolves.toBe(
      "bi-dong-vao",
    );

    // Việc khác: xung đột rơi đúng vào file ĐƯỢC chọn → bị chặn.
    const store2 = new MemStore();
    const journal2 = new MemJournal();
    const kernel2 = makeKernel(store2, journal2);
    const job2 = await kernel2.enqueue({
      title: "Việc chọn đúng file xung đột",
      kind: "shell",
      commandLine: "printf 'data-v3' > data.txt && printf 'moi' > them.txt",
      worktreeSource: source,
    });
    await kernel2.runCycle(1);
    await writeFile(join(source, "data.txt"), "bi-dong-vao-2", "utf8");

    const blocked = await kernel2.applyWorktree(job2.id, {
      dryRun: false,
      files: ["data.txt", "them.txt"],
    });
    expect(blocked.applied).toBe(false);
    expect(
      blocked.entries.find((e) => e.change.path === "data.txt")?.status,
    ).toBe("conflict");
    // Không gộp gì cả: cả file sẵn sàng (them.txt) cũng không được ghi:
    expect(existsSync(join(source, "them.txt"))).toBe(false);
    await expect(readFile(join(source, "data.txt"), "utf8")).resolves.toBe(
      "bi-dong-vao-2",
    );
    const refused = journal2.entries.filter(
      (e) => e.event === "job.worktree.apply.refused",
    );
    expect(refused).toHaveLength(1);
    expect(refused[0]?.message).toContain("CHỌN LỌC");
  });

  it("(d) danh sách chọn sai dạng: '..', tuyệt đối, đường lạ, lẫn mục sai → lỗi rõ ràng, không gộp gì cả", async () => {
    const store = new MemStore();
    const kernel = makeKernel(store, new MemJournal());
    const jobId = await runThreeChangeJob(kernel);

    await expect(
      kernel.applyWorktree(jobId, { dryRun: false, files: ["../evil.txt"] }),
    ).rejects.toThrow(/chứa đoạn "\.\." thoát khỏi cây/);
    await expect(
      kernel.applyWorktree(jobId, { dryRun: false, files: ["/tmp/abs.txt"] }),
    ).rejects.toThrow(/TUYỆT ĐỐI/);
    await expect(
      kernel.applyWorktree(jobId, { dryRun: false, files: ["khong-co.txt"] }),
    ).rejects.toThrow(/không có trong bảng kê/);
    // Lẫn một mục sai trong danh sách có mục đúng → vẫn lỗi, không gộp:
    await expect(
      kernel.applyWorktree(jobId, {
        dryRun: false,
        files: ["data.txt", "../evil.txt"],
      }),
    ).rejects.toThrow(/thoát khỏi cây/);

    // Nguồn + hồ sơ nguyên vẹn sau mọi lần lỗi:
    await expect(readFile(join(source, "data.txt"), "utf8")).resolves.toBe(
      "noi-dung-goc",
    );
    expect(existsSync(join(root, "evil.txt"))).toBe(false);
    const stored = (await store.load()).find((j) => j.id === jobId);
    expect(stored?.worktreeAppliedFiles).toEqual([]);
    expect(stored?.worktreeAppliedAt).toBeNull();
  });

  it("(e) không --files: hành vi + thông báo sự kiện nguyên văn như cải tiến 19", async () => {
    const store = new MemStore();
    const journal = new MemJournal();
    const kernel = makeKernel(store, journal);
    const jobId = await runThreeChangeJob(kernel);

    const outcome = await kernel.applyWorktree(jobId, { dryRun: false });
    expect(outcome.applied).toBe(true);
    expect(outcome.selectedFiles).toBeNull();
    expect(outcome.skippedChanges).toBe(0);
    const applied = journal.entries.filter(
      (e) => e.event === "job.worktree.applied",
    );
    expect(applied).toHaveLength(1);
    expect(applied[0]?.message).toBe(
      `Đã gộp bảng kê worktree của việc "Việc đổi ba đường" về nguồn ${source}: 3 tệp ghi, 0 liên kết mềm, 0 mục xoá (tổng 3 dòng bảng kê, nguồn đã kiểm chứng nguyên trạng trước khi ghi).`,
    );
    expect(
      (await store.load()).find((j) => j.id === jobId)?.worktreeAppliedAt,
    ).toBe("2026-11-28T00:00:00.000Z");
  });

  it("bộ gộp tự chặn: plan/apply với đường lạ trong danh sách chọn → ném lỗi rõ ràng", async () => {
    const store = new MemStore();
    const kernel = makeKernel(store, new MemJournal());
    const jobId = await runThreeChangeJob(kernel);
    const stored = (await store.load()).find((j) => j.id === jobId);
    if (!stored) {
      throw new Error("Phải có việc vừa chạy trong kho.");
    }
    const applier = new FileWorktreeApplier(sandboxRoot);
    await expect(applier.plan(stored, ["khong-co.txt"])).rejects.toThrow(
      /không có trong bảng kê/,
    );
    await expect(applier.apply(stored, ["khong-co.txt"])).rejects.toThrow(
      /không có trong bảng kê/,
    );
  });
});
