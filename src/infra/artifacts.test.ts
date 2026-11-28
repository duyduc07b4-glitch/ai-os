import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job, JobArtifact } from "../domain/job.js";
import { Kernel } from "../domain/kernel.js";
import type {
  ArtifactInventory,
  Clock,
  IdGen,
  Journal,
  JournalEntry,
  JobStore,
  Sleeper,
  StopSignal,
  WorkerResult,
  WorkerRunner,
} from "../domain/ports.js";
import { defaultPolicyConfig } from "../domain/policy.js";
import { FileArtifactInventory } from "./fileArtifactInventory.js";
import { ShellWorker } from "./shellWorker.js";
import { SandboxWorkerEnvironment } from "./workerEnvironment.js";

/** Băm tính "bằng tay" trong test để đối chiếu với mã băm bộ kiểm kê ghi. */
function sha256Of(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("FileArtifactInventory — kiểm kê thư mục riêng của việc", () => {
  let sandboxRoot: string;

  beforeEach(async () => {
    sandboxRoot = await mkdtemp(join(tmpdir(), "ai-os-artifacts-test-"));
  });

  afterEach(async () => {
    await rm(sandboxRoot, { recursive: true, force: true });
  });

  it("thư mục riêng chưa tồn tại → danh sách rỗng, không lỗi", async () => {
    const inventory = new FileArtifactInventory(sandboxRoot);
    await expect(inventory.inventory("job-chua-tung-chay")).resolves.toEqual(
      [],
    );
  });

  it("việc tạo 2 file → liệt kê đúng tên, kích thước, đường dẫn đầy đủ và băm khớp tính tay", async () => {
    const dir = join(sandboxRoot, "job-2-file");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "bao-cao.txt"), "xin chao", "utf8");
    await writeFile(join(dir, "so-lieu.csv"), "a,b\n1,2\n", "utf8");

    const artifacts = await new FileArtifactInventory(sandboxRoot).inventory(
      "job-2-file",
    );

    expect(artifacts.map((a) => a.name)).toEqual([
      "bao-cao.txt",
      "so-lieu.csv",
    ]);
    const report = artifacts[0];
    expect(report?.path).toBe(join(dir, "bao-cao.txt"));
    expect(report?.sizeBytes).toBe(8);
    expect(report?.sha256).toBe(sha256Of("xin chao"));
    expect(report?.oversized).toBe(false);
    expect(Number.isNaN(Date.parse(report?.modifiedAt ?? ""))).toBe(false);
    const csv = artifacts[1];
    expect(csv?.sizeBytes).toBe(8);
    expect(csv?.sha256).toBe(sha256Of("a,b\n1,2\n"));
  });

  it("chỉ kiểm kê tầng trên cùng: thư mục con và file trong nó bị bỏ qua hẳn", async () => {
    const dir = join(sandboxRoot, "job-long-nhau");
    await mkdir(join(dir, "thu-muc-con"), { recursive: true });
    await writeFile(join(dir, "tren-cung.txt"), "o tren", "utf8");
    await writeFile(join(dir, "thu-muc-con", "ben-trong.txt"), "o duoi", "utf8");

    const artifacts = await new FileArtifactInventory(sandboxRoot).inventory(
      "job-long-nhau",
    );

    expect(artifacts.map((a) => a.name)).toEqual(["tren-cung.txt"]);
  });

  it("file quá lớn → ghi chú quá lớn thay vì băm (sha256 null); file nhỏ vẫn băm bình thường", async () => {
    const dir = join(sandboxRoot, "job-file-lon");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "lon.txt"), "0123456789".repeat(4), "utf8"); // 40 byte
    await writeFile(join(dir, "nho.txt"), "abc", "utf8"); // 3 byte

    // Ngưỡng băm tiêm nhỏ (10 byte) để test không phải tạo file 100MB thật.
    const inventory = new FileArtifactInventory(sandboxRoot, 10);
    const artifacts = await inventory.inventory("job-file-lon");
    const big = artifacts.find((a) => a.name === "lon.txt");
    const small = artifacts.find((a) => a.name === "nho.txt");

    expect(big?.sizeBytes).toBe(40);
    expect(big?.oversized).toBe(true);
    expect(big?.sha256).toBeNull();
    expect(small?.oversized).toBe(false);
    expect(small?.sha256).toBe(sha256Of("abc"));
  });
});

// --- Bản giả hạ tầng cho test tầng nhân (giống mẫu kernel.test.ts). ---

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

/** Worker giả: dòng lệnh chứa "mock-fail" thì thất bại, còn lại thành công. */
class FakeWorker implements WorkerRunner {
  async run(job: Job): Promise<WorkerResult> {
    if (job.commandLine.includes("mock-fail")) {
      return { ok: false, exitCode: 1, output: "fake: thất bại theo kịch bản." };
    }
    return { ok: true, exitCode: 0, output: "fake: thành công." };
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

describe("Nhân — kiểm kê sản phẩm đầu ra khi việc done", () => {
  it("việc done → danh sách kiểm kê được lưu vào hồ sơ việc + sự kiện job.artifacts", async () => {
    const store = new MemStore();
    const journal = new MemJournal();
    const canned: JobArtifact[] = [
      {
        name: "ket-qua.txt",
        path: "/hop/job-x/ket-qua.txt",
        sizeBytes: 12,
        sha256: "a".repeat(64),
        modifiedAt: "2026-11-28T00:00:00.000Z",
        oversized: false,
      },
    ];
    let inventoriedFor: string | null = null;
    const inventory: ArtifactInventory = {
      inventory: async (jobId: string) => {
        inventoriedFor = jobId;
        return canned;
      },
    };
    const kernel = new Kernel({
      store,
      journal,
      stopSignal: new MemStop(),
      workers: { mock: new FakeWorker() },
      clock: fixedClock,
      idGen: sequentialIds("job-x"),
      sleeper: noSleep,
      config: defaultPolicyConfig,
      artifactInventory: inventory,
    });

    const job = await kernel.enqueue({
      title: "Việc ra sản phẩm",
      kind: "mock",
      commandLine: "mock-lam-viec",
    });
    await kernel.runCycle(1);

    const stored = (await store.load()).find((j) => j.id === job.id);
    expect(stored?.status).toBe("done");
    expect(stored?.artifacts).toEqual(canned);
    expect(inventoriedFor).toBe(job.id);
    const events = journal.entries.map((e) => e.event);
    expect(events).toContain("job.artifacts");
    const note = journal.entries.find((e) => e.event === "job.artifacts");
    expect(note?.message).toContain("ket-qua.txt");
  });

  it("việc failed → KHÔNG kiểm kê: bộ kiểm kê không được gọi, danh sách giữ rỗng", async () => {
    const store = new MemStore();
    const journal = new MemJournal();
    let inventoryCalls = 0;
    const inventory: ArtifactInventory = {
      inventory: async () => {
        inventoryCalls += 1;
        return [];
      },
    };
    const kernel = new Kernel({
      store,
      journal,
      stopSignal: new MemStop(),
      workers: { mock: new FakeWorker() },
      clock: fixedClock,
      idGen: sequentialIds("job-hong"),
      sleeper: noSleep,
      config: defaultPolicyConfig,
      artifactInventory: inventory,
    });

    const job = await kernel.enqueue({
      title: "Việc sẽ hỏng",
      kind: "mock",
      commandLine: "mock-fail ngay",
    });
    await kernel.runCycle(1);

    const stored = (await store.load()).find((j) => j.id === job.id);
    expect(stored?.status).toBe("failed");
    expect(stored?.artifacts).toEqual([]);
    expect(inventoryCalls).toBe(0);
    expect(journal.entries.map((e) => e.event)).not.toContain("job.artifacts");
  });

  it("đầu-cuối bằng worker shell THẬT: file việc ghi trong hộp của nó được kiểm kê với băm đúng", async () => {
    const sandboxRoot = await mkdtemp(join(tmpdir(), "ai-os-artifacts-e2e-"));
    try {
      const store = new MemStore();
      const journal = new MemJournal();
      const kernel = new Kernel({
        store,
        journal,
        stopSignal: new MemStop(),
        workers: {
          shell: new ShellWorker(5000, {
            environment: new SandboxWorkerEnvironment(sandboxRoot),
            memoryLimitMb: 0,
          }),
        },
        clock: fixedClock,
        idGen: sequentialIds("job-shell"),
        sleeper: noSleep,
        config: defaultPolicyConfig,
        artifactInventory: new FileArtifactInventory(sandboxRoot),
      });

      const job = await kernel.enqueue({
        title: "Viết báo cáo",
        kind: "shell",
        commandLine: "printf 'noi-dung-bao-cao' > bao-cao.txt",
      });
      await kernel.runCycle(1);

      const stored = (await store.load()).find((j) => j.id === job.id);
      expect(stored?.status).toBe("done");
      expect(stored?.artifacts).toHaveLength(1);
      const artifact = stored?.artifacts[0];
      expect(artifact?.name).toBe("bao-cao.txt");
      expect(artifact?.path).toBe(join(sandboxRoot, job.id, "bao-cao.txt"));
      expect(artifact?.sizeBytes).toBe(16);
      expect(artifact?.sha256).toBe(sha256Of("noi-dung-bao-cao"));
      expect(artifact?.oversized).toBe(false);
    } finally {
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  });
});
