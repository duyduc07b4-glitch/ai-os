// Test WORKTREE (cách ly thư mục kiểu worktree): sao chép cây nguồn,
// kiểm nguồn trên đĩa, bảng kê thay đổi, cổng môi trường tạo bản sao,
// và đầu-cuối qua nhân với worker shell thật — hai việc cùng một
// nguồn không dẫm nhau, nguồn không bao giờ bị ghi, việc hỏng vẫn có
// bảng kê, lần thử lại bắt đầu từ bản sao sạch, chuỗi băm nhật ký
// vẫn nguyên vẹn sau khi thêm loại sự kiện mới.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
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
  FileWorktreeInventory,
  prepareWorktreeCopy,
  validateWorktreeSourceDir,
  worktreeCopyDir,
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

describe("copyWorktreeTree — sao chép cây nguồn", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ai-os-wt-copy-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("chép đủ file, thư mục con, liên kết mềm; giữ quyền thực thi của file", async () => {
    const source = await makeSource(root);
    await writeFile(join(source, "chay.sh"), "#!/bin/sh\necho ok\n", "utf8");
    await chmod(join(source, "chay.sh"), 0o755);
    const dest = join(root, "ban-sao");

    const result = await copyWorktreeTree(source, dest);

    expect(result.files).toBe(3);
    expect(result.totalBytes).toBe(
      Buffer.byteLength("noi-dung-goc") +
        Buffer.byteLength("code-v1") +
        Buffer.byteLength("#!/bin/sh\necho ok\n"),
    );
    await expect(readFile(join(dest, "data.txt"), "utf8")).resolves.toBe(
      "noi-dung-goc",
    );
    await expect(
      readFile(join(dest, "sub", "code.txt"), "utf8"),
    ).resolves.toBe("code-v1");
    await expect(readFile(join(dest, "link.txt"), "utf8")).resolves.toBe(
      "noi-dung-goc",
    );
    const { stat } = await import("node:fs/promises");
    const mode = (await stat(join(dest, "chay.sh"))).mode;
    expect(mode & 0o111).not.toBe(0);
  });

  it("nguồn vượt trần kích thước: ném lỗi rõ con số trần", async () => {
    const source = await makeSource(root);
    await expect(
      copyWorktreeTree(source, join(root, "ban-sao"), 4),
    ).rejects.toThrow(/quá lớn.*trần 4 byte/);
  });

  it("cây nguồn chứa fifo: ném lỗi rõ đường dẫn, không chép dở lặng lẽ", async () => {
    const source = await makeSource(root);
    execFileSync("mkfifo", [join(source, "ong.fifo")]);
    await expect(
      copyWorktreeTree(source, join(root, "ban-sao")),
    ).rejects.toThrow(/không sao chép được.*ong\.fifo/);
  });
});

describe("validateWorktreeSourceDir — kiểm nguồn trên đĩa", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ai-os-wt-validate-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("nguồn không tồn tại → lỗi rõ; nguồn là FILE → lỗi rõ", async () => {
    await expect(
      validateWorktreeSourceDir(join(root, "khong-co")),
    ).rejects.toThrow(/không tồn tại/);
    const filePath = join(root, "file.txt");
    await writeFile(filePath, "x", "utf8");
    await expect(validateWorktreeSourceDir(filePath)).rejects.toThrow(
      /không phải là thư mục/,
    );
  });

  it("nguồn là thư mục nhà của người dùng → bị cấm", async () => {
    const source = await makeSource(root);
    await expect(
      validateWorktreeSourceDir(source, { homeDir: source }),
    ).rejects.toThrow(/thư mục NHÀ/);
  });

  it("chồng lấp hai chiều với thư mục dữ liệu OS → bị cấm cả hai chiều", async () => {
    const dataDir = join(root, "os-data");
    await mkdir(join(dataDir, "trong"), { recursive: true });
    // Nguồn nằm TRONG thư mục dữ liệu:
    await expect(
      validateWorktreeSourceDir(join(dataDir, "trong"), { dataDir }),
    ).rejects.toThrow(/chồng lấp/);
    // Nguồn CHỨA thư mục dữ liệu:
    await expect(
      validateWorktreeSourceDir(root, { dataDir }),
    ).rejects.toThrow(/chồng lấp/);
  });

  it("nguồn hợp lệ, không chồng lấp: qua và trả đường dẫn đã phân giải", async () => {
    const source = await makeSource(root);
    await expect(
      validateWorktreeSourceDir(source, {
        dataDir: join(root, "os-data"),
        homeDir: join(root, "nha-ai-khac"),
      }),
    ).resolves.toBe(source);
  });
});

describe("prepareWorktreeCopy — chuẩn bị bản sao cho một lần chạy", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ai-os-wt-prepare-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("tạo bản sao đúng vị trí quy ước, nội dung khớp nguồn, nguồn không đổi", async () => {
    const source = await makeSource(root);
    const sandboxRoot = join(root, "sandbox");
    const copyDir = await prepareWorktreeCopy({
      sandboxRoot,
      jobId: "job-1",
      attempt: 0,
      source,
    });
    expect(copyDir).toBe(worktreeCopyDir(sandboxRoot, "job-1", 0));
    await expect(readFile(join(copyDir, "data.txt"), "utf8")).resolves.toBe(
      "noi-dung-goc",
    );
    await expect(readFile(join(source, "data.txt"), "utf8")).resolves.toBe(
      "noi-dung-goc",
    );
  });

  it("chuẩn bị lại cùng lần thử sau khi bản sao bị sửa: bản sao SẠCH lại từ nguồn", async () => {
    const source = await makeSource(root);
    const sandboxRoot = join(root, "sandbox");
    const options = { sandboxRoot, jobId: "job-1", attempt: 0, source };
    const copyDir = await prepareWorktreeCopy(options);
    await writeFile(join(copyDir, "data.txt"), "da-bi-sua", "utf8");
    await writeFile(join(copyDir, "rac.txt"), "rac", "utf8");

    await prepareWorktreeCopy(options);

    await expect(readFile(join(copyDir, "data.txt"), "utf8")).resolves.toBe(
      "noi-dung-goc",
    );
    expect(existsSync(join(copyDir, "rac.txt"))).toBe(false);
  });

  it("nguồn vượt trần: ném lỗi và bản sao dở bị dọn sạch", async () => {
    const source = await makeSource(root);
    const sandboxRoot = join(root, "sandbox");
    await expect(
      prepareWorktreeCopy({
        sandboxRoot,
        jobId: "job-1",
        attempt: 0,
        source,
        maxCopyBytes: 4,
      }),
    ).rejects.toThrow(/quá lớn/);
    expect(existsSync(worktreeCopyDir(sandboxRoot, "job-1", 0))).toBe(false);
  });
});

describe("diffWorktreeTrees — bảng kê thay đổi", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ai-os-wt-diff-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("đủ ba loại thêm/sửa/xoá với băm đúng; file không đổi không vào bảng kê", async () => {
    const source = await makeSource(root);
    const copy = join(root, "ban-sao");
    await copyWorktreeTree(source, copy);
    await writeFile(join(copy, "them.txt"), "tep-moi", "utf8");
    await writeFile(join(copy, "sub", "code.txt"), "code-v2", "utf8");
    await rm(join(copy, "data.txt"));

    const changes = await diffWorktreeTrees(source, copy);

    expect(changes.map((c) => `${c.kind}:${c.path}`)).toEqual([
      "deleted:data.txt",
      "modified:sub/code.txt",
      "added:them.txt",
    ]);
    const deleted = changes.find((c) => c.path === "data.txt");
    expect(deleted?.sizeBytes).toBe(Buffer.byteLength("noi-dung-goc"));
    expect(deleted?.sha256).toBeNull();
    const modified = changes.find((c) => c.path === "sub/code.txt");
    expect(modified?.sha256).toBe(sha256Of("code-v2"));
    const added = changes.find((c) => c.path === "them.txt");
    expect(added?.sha256).toBe(sha256Of("tep-moi"));
    expect(added?.oversized).toBe(false);
  });

  it("liên kết mềm đổi đích → modified không băm; giữ nguyên đích → không vào bảng kê", async () => {
    const source = await makeSource(root);
    const copy = join(root, "ban-sao");
    await copyWorktreeTree(source, copy);
    await expect(diffWorktreeTrees(source, copy)).resolves.toEqual([]);

    await rm(join(copy, "link.txt"));
    await symlink("sub/code.txt", join(copy, "link.txt"));
    const changes = await diffWorktreeTrees(source, copy);
    expect(changes).toEqual([
      {
        path: "link.txt",
        kind: "modified",
        sizeBytes: null,
        sha256: null,
        sourceSha256: null,
        linkTarget: "sub/code.txt",
        sourceLinkTarget: "data.txt",
        oversized: false,
      },
    ]);
  });

  it("file vượt ngưỡng băm: so bằng kích thước — cùng cỡ khác nội dung coi như không đổi, khác cỡ là modified không băm", async () => {
    const source = await makeSource(root);
    const copy = join(root, "ban-sao");
    await copyWorktreeTree(source, copy);
    // Ngưỡng băm tiêm 4 byte: data.txt (12 byte) vượt ngưỡng.
    await writeFile(join(copy, "data.txt"), "noi-dung-KHA", "utf8"); // cùng 12 byte
    await expect(diffWorktreeTrees(source, copy, 4)).resolves.toEqual([]);
    await writeFile(join(copy, "data.txt"), "ngan-hon", "utf8"); // 8 byte
    const changes = await diffWorktreeTrees(source, copy, 4);
    const entry = changes.find((c) => c.path === "data.txt");
    expect(entry?.kind).toBe("modified");
    expect(entry?.oversized).toBe(true);
    expect(entry?.sha256).toBeNull();
  });
});

describe("SandboxWorkerEnvironment — việc worktree chạy trong bản sao", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ai-os-wt-env-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function jobWithSource(source: string | null): Job {
    return {
      id: "job-env",
      title: "Việc môi trường",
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
      worktreeChanges: [],
      worktreeAppliedAt: null,
      worktreeAppliedFiles: [],
      artifacts: [],
      status: "queued",
      createdAt: "2026-11-28T00:00:00.000Z",
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      output: "",
      agentOutput: "",
      blockedReason: null,
    };
  }

  it("việc có nguồn: cwd là bản sao, HOME cũng trỏ vào bản sao, nội dung khớp nguồn", async () => {
    const source = await makeSource(root);
    const sandboxRoot = join(root, "sandbox");
    const env = new SandboxWorkerEnvironment(sandboxRoot, {}, {
      dataDir: join(root, "os-data"),
    });
    const launch = await env.prepare(jobWithSource(source));
    expect(launch.cwd).toBe(worktreeCopyDir(sandboxRoot, "job-env", 0));
    expect(launch.env.HOME).toBe(launch.cwd);
    await expect(readFile(join(launch.cwd, "data.txt"), "utf8")).resolves.toBe(
      "noi-dung-goc",
    );
  });

  it("việc có nguồn nhưng cổng chưa lắp quản lý worktree: từ chối rõ ràng", async () => {
    const source = await makeSource(root);
    const env = new SandboxWorkerEnvironment(join(root, "sandbox"), {});
    await expect(env.prepare(jobWithSource(source))).rejects.toThrow(
      /chưa được lắp quản lý worktree/,
    );
  });

  it("việc thường (không nguồn): cwd là thư mục riêng như trước", async () => {
    const env = new SandboxWorkerEnvironment(join(root, "sandbox"), {});
    const launch = await env.prepare(jobWithSource(null));
    expect(launch.cwd).toBe(join(root, "sandbox", "job-env"));
  });
});

// --- Bản giả hạ tầng cho test tầng nhân (giống mẫu artifacts.test.ts). ---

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

describe("Nhân + worktree — đầu-cuối bằng worker shell thật", () => {
  let root: string;
  let source: string;
  let sandboxRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ai-os-wt-e2e-"));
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
    envOptions?: { maxCopyBytes?: number },
  ): Kernel {
    return new Kernel({
      store,
      journal,
      stopSignal: new MemStop(),
      workers: {
        shell: new ShellWorker(5000, {
          environment: new SandboxWorkerEnvironment(sandboxRoot, process.env, {
            dataDir,
            maxCopyBytes: envOptions?.maxCopyBytes,
          }),
          memoryLimitMb: 0,
        }),
      },
      clock: fixedClock,
      idGen: sequentialIds("job-wt"),
      sleeper: noSleep,
      config: defaultPolicyConfig,
      worktreeInventory: new FileWorktreeInventory(sandboxRoot),
    });
  }

  it("hai việc CÙNG một nguồn sửa cùng một tệp khác nhau: nguồn nguyên vẹn, hai bảng kê khác nhau và đúng của từng việc", async () => {
    const store = new MemStore();
    const journal = new MemJournal();
    const kernel = makeKernel(store, journal);

    const job1 = await kernel.enqueue({
      title: "Việc 1",
      kind: "shell",
      commandLine: "printf 'ban-cua-viec-1' > data.txt",
      worktreeSource: source,
    });
    const job2 = await kernel.enqueue({
      title: "Việc 2",
      kind: "shell",
      commandLine: "printf 'ban-cua-viec-2' > data.txt",
      worktreeSource: source,
    });
    await kernel.runCycle(1);

    const jobs = await store.load();
    const stored1 = jobs.find((j) => j.id === job1.id);
    const stored2 = jobs.find((j) => j.id === job2.id);
    expect(stored1?.status).toBe("done");
    expect(stored2?.status).toBe("done");
    expect(stored1?.worktreeChanges).toEqual([
      {
        path: "data.txt",
        kind: "modified",
        sizeBytes: Buffer.byteLength("ban-cua-viec-1"),
        sha256: sha256Of("ban-cua-viec-1"),
        sourceSha256: sha256Of("noi-dung-goc"),
        linkTarget: null,
        sourceLinkTarget: null,
        oversized: false,
      },
    ]);
    expect(stored2?.worktreeChanges).toEqual([
      {
        path: "data.txt",
        kind: "modified",
        sizeBytes: Buffer.byteLength("ban-cua-viec-2"),
        sha256: sha256Of("ban-cua-viec-2"),
        sourceSha256: sha256Of("noi-dung-goc"),
        linkTarget: null,
        sourceLinkTarget: null,
        oversized: false,
      },
    ]);
    // Nguồn KHÔNG bị hai việc ghi vào:
    await expect(readFile(join(source, "data.txt"), "utf8")).resolves.toBe(
      "noi-dung-goc",
    );
    // Sự kiện riêng cho từng việc + bản sao đã dọn:
    const diffEvents = journal.entries.filter(
      (e) => e.event === "job.worktree.diff",
    );
    expect(diffEvents).toHaveLength(2);
    expect(existsSync(worktreeCopyDir(sandboxRoot, job1.id, 0))).toBe(false);
    expect(existsSync(worktreeCopyDir(sandboxRoot, job2.id, 0))).toBe(false);
  });

  it("một việc thêm + sửa + xoá: bảng kê đủ ba loại trong hồ sơ việc", async () => {
    const store = new MemStore();
    const kernel = makeKernel(store, new MemJournal());
    const job = await kernel.enqueue({
      title: "Việc đổi đủ kiểu",
      kind: "shell",
      commandLine:
        "printf 'tep-moi' > them.txt && printf 'code-v2' > sub/code.txt && rm data.txt",
      worktreeSource: source,
    });
    await kernel.runCycle(1);

    const stored = (await store.load()).find((j) => j.id === job.id);
    expect(stored?.status).toBe("done");
    expect(
      stored?.worktreeChanges.map((c) => `${c.kind}:${c.path}`),
    ).toEqual(["deleted:data.txt", "modified:sub/code.txt", "added:them.txt"]);
    await expect(readFile(join(source, "data.txt"), "utf8")).resolves.toBe(
      "noi-dung-goc",
    );
  });

  it("việc FAILED vẫn có bảng kê và bản sao vẫn được dọn", async () => {
    const store = new MemStore();
    const journal = new MemJournal();
    const kernel = makeKernel(store, journal);
    const job = await kernel.enqueue({
      title: "Việc hỏng giữa chừng",
      kind: "shell",
      commandLine: "printf 'x' > moi.txt; exit 1",
      worktreeSource: source,
    });
    await kernel.runCycle(1);

    const stored = (await store.load()).find((j) => j.id === job.id);
    expect(stored?.status).toBe("failed");
    expect(stored?.worktreeChanges).toEqual([
      {
        path: "moi.txt",
        kind: "added",
        sizeBytes: 1,
        sha256: sha256Of("x"),
        sourceSha256: null,
        linkTarget: null,
        sourceLinkTarget: null,
        oversized: false,
      },
    ]);
    expect(
      journal.entries.some((e) => e.event === "job.worktree.diff"),
    ).toBe(true);
    expect(existsSync(worktreeCopyDir(sandboxRoot, job.id, 0))).toBe(false);
  });

  it("thử lại: lần 2 bắt đầu từ bản sao SẠCH — thay đổi của lần 1 không còn", async () => {
    const store = new MemStore();
    const kernel = makeKernel(store, new MemJournal());
    const marker = join(root, "da-chay-lan-1");
    const job = await kernel.enqueue({
      title: "Việc chập chờn",
      kind: "shell",
      commandLine: `if [ -f ${marker} ]; then cat data.txt; else printf 'LAN1' >> data.txt; touch ${marker}; exit 1; fi`,
      maxRetries: 1,
      worktreeSource: source,
    });

    await kernel.runCycle(1);
    let stored = (await store.load()).find((j) => j.id === job.id);
    expect(stored?.status).toBe("queued"); // đã xếp lại để thử lần 2
    expect(stored?.attempts).toBe(1);
    // Bảng kê lần 1 ghi đúng phần nối thêm:
    expect(stored?.worktreeChanges).toEqual([
      {
        path: "data.txt",
        kind: "modified",
        sizeBytes: Buffer.byteLength("noi-dung-gocLAN1"),
        sha256: sha256Of("noi-dung-gocLAN1"),
        sourceSha256: sha256Of("noi-dung-goc"),
        linkTarget: null,
        sourceLinkTarget: null,
        oversized: false,
      },
    ]);

    await kernel.runCycle(2);
    stored = (await store.load()).find((j) => j.id === job.id);
    expect(stored?.status).toBe("done");
    // Lần 2 đọc được nội dung GỐC (không có LAN1) → bản sao lần 2 sạch:
    expect(stored?.output).toContain("noi-dung-goc");
    expect(stored?.output).not.toContain("LAN1");
    // Lần 2 không đổi gì → bảng kê được tính lại thành rỗng:
    expect(stored?.worktreeChanges).toEqual([]);
  });

  it("nguồn vượt trần kích thước: việc failed TRƯỚC khi chạy với lý do rõ trong đầu ra", async () => {
    const store = new MemStore();
    const kernel = makeKernel(store, new MemJournal(), { maxCopyBytes: 4 });
    const job = await kernel.enqueue({
      title: "Việc nguồn quá lớn",
      kind: "shell",
      commandLine: "echo khong-bao-gio-chay",
      worktreeSource: source,
    });
    await kernel.runCycle(1);

    const stored = (await store.load()).find((j) => j.id === job.id);
    expect(stored?.status).toBe("failed");
    expect(stored?.output).toContain("không chuẩn bị được môi trường chạy");
    expect(stored?.output).toContain("quá lớn");
    expect(stored?.worktreeChanges).toEqual([]);
  });

  it("nạp việc với nguồn bị cấm ở domain (/etc): bị từ chối ngay tại cổng nạp", async () => {
    const kernel = makeKernel(new MemStore(), new MemJournal());
    await expect(
      kernel.enqueue({
        title: "Việc nguồn cấm",
        kind: "shell",
        commandLine: "true",
        worktreeSource: "/etc",
      }),
    ).rejects.toThrow(/bị cấm/);
  });

  it("chuỗi băm nhật ký vẫn NGUYÊN VẸN sau một việc worktree chạy thật đầu-cuối", async () => {
    const hasher = new Sha256Hasher();
    const store = new FileJobStore(join(dataDir, "queue.json"));
    const journal = new FileJournal(join(dataDir, "journal.jsonl"), hasher);
    const kernel = makeKernel(store, journal);
    const job = await kernel.enqueue({
      title: "Việc kiểm chuỗi",
      kind: "shell",
      commandLine: "printf 'ok' > ket-qua.txt",
      worktreeSource: source,
    });
    await kernel.runCycle(1);

    const stored = (await store.load()).find((j) => j.id === job.id);
    expect(stored?.status).toBe("done");
    const entries = await journal.all();
    expect(entries.some((e) => e.event === "job.worktree.diff")).toBe(true);
    const report = verifyChain(entries, hasher);
    expect(report.ok).toBe(true);
    expect(report.protectedCount).toBe(entries.length);
  });
});
