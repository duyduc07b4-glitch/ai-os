import type { Job, JobKind } from "./job.js";
import { Kernel } from "./kernel.js";
import type {
  Clock,
  DataLock,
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
  TraceExporter,
  WorkerResult,
  WorkerRunInput,
  WorkerRunner,
} from "./ports.js";
import { memoryEntryId } from "./memory.js";
import { defaultPolicyConfig, type PolicyConfig } from "./policy.js";
import { buildOtlpTracePayloadForSpans } from "./tracing.js";

/**
 * Worker giả định nghĩa ngay trong test (domain không được import infra —
 * cổng kiểm tra của khung bắt đúng lỗi này). Quy ước giống bản ở infra:
 * dòng lệnh chứa "mock-fail" thì thất bại, còn lại thành công.
 */
class FakeWorker implements WorkerRunner {
  async run(job: Job): Promise<WorkerResult> {
    if (job.commandLine.includes("mock-fail")) {
      return { ok: false, exitCode: 1, output: "fake: thất bại theo kịch bản." };
    }
    return { ok: true, exitCode: 0, output: `fake: đã chạy "${job.commandLine}".` };
  }
}

// --- Bản giả hạ tầng, cài ngay trong test: nhân chạy không cần file thật. ---

/** Worker "chập chờn": failTimes lần chạy đầu thất bại, từ lần sau thành công. */
class FlakyWorker implements WorkerRunner {
  private runs = 0;
  constructor(private readonly failTimes: number) {}
  async run(job: Job): Promise<WorkerResult> {
    this.runs += 1;
    if (this.runs <= this.failTimes) {
      return { ok: false, exitCode: 1, output: "flaky: lỗi tạm thời." };
    }
    return {
      ok: true,
      exitCode: 0,
      output: `flaky: đã chạy "${job.commandLine}".`,
    };
  }
}

/** Worker agent giả: ghi lại mọi prompt đã nhận để kiểm chứng việc truyền prompt. */
class PromptRecordingWorker implements WorkerRunner {
  readonly receivedPrompts: string[] = [];
  async run(job: Job): Promise<WorkerResult> {
    this.receivedPrompts.push(job.commandLine);
    return {
      ok: true,
      exitCode: 0,
      output: `agent-fake: đã xử lý prompt "${job.commandLine}".`,
    };
  }
}

/**
 * Worker giả bật công tắc STOP ngay GIỮA lúc đang chạy việc — dùng để chứng
 * minh serve cho chu kỳ hiện tại chạy xong gọn gàng rồi mới dừng vòng lặp.
 */
class StopFlippingWorker implements WorkerRunner {
  constructor(private readonly stop: MemStop) {}
  async run(job: Job): Promise<WorkerResult> {
    this.stop.stopped = true;
    return {
      ok: true,
      exitCode: 0,
      output: `stop-flip: đã chạy "${job.commandLine}".`,
    };
  }
}

/**
 * Bộ ngủ giả có kịch bản: ghi lại mọi lần được gọi (kèm số mili-giây) và
 * chạy kịch bản theo số thứ tự lần ngủ — test điều khiển thời gian hoàn
 * toàn, không chờ thời gian thật.
 */
function scriptedSleeper(onSleep: (call: number) => Promise<void> | void) {
  const calls: number[] = [];
  const sleeper: Sleeper = {
    sleep: async (ms: number) => {
      calls.push(ms);
      await onSleep(calls.length);
    },
  };
  return { sleeper, calls };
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
  stopped = false;
  async isStopped(): Promise<boolean> {
    return this.stopped;
  }
}

const fixedClock: Clock = { nowIso: () => "2026-11-28T00:00:00.000Z" };
const noSleep: Sleeper = { sleep: async () => {} };

/**
 * Đồng hồ giả điều khiển được: test tự quyết "bây giờ" là mấy giờ và cho
 * thời gian trôi theo ý mình — không ai phải chờ thời gian thật.
 */
class MutableClock implements Clock {
  private nowMs: number;
  constructor(startIso: string) {
    this.nowMs = Date.parse(startIso);
  }
  nowIso(): string {
    return new Date(this.nowMs).toISOString();
  }
  advanceMs(ms: number): void {
    this.nowMs += ms;
  }
}

function makeKernel(
  config: PolicyConfig = defaultPolicyConfig,
  workers: Partial<Record<JobKind, WorkerRunner>> = {
    shell: new FakeWorker(),
    mock: new FakeWorker(),
  },
  sleeper: Sleeper = noSleep,
  clock: Clock = fixedClock,
  timeZone?: string,
) {
  const store = new MemStore();
  const journal = new MemJournal();
  const stop = new MemStop();
  let counter = 0;
  const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
  const kernel = new Kernel({
    store,
    journal,
    stopSignal: stop,
    workers,
    clock,
    idGen,
    sleeper,
    config,
    timeZone,
  });
  return { kernel, journal, stop };
}

describe("Kernel — heartbeat với worker giả", () => {
  it("chạy việc an toàn từ queued sang done và ghi nhật ký đầy đủ", async () => {
    const { kernel, journal } = makeKernel();
    await kernel.enqueue({ title: "Xem giờ", kind: "mock", commandLine: "date" });
    const summaries = await kernel.runHeartbeat(1);
    expect(summaries[0]?.ran).toBe(1);

    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("done");
    expect(jobs[0]?.exitCode).toBe(0);

    const events = journal.entries.map((e) => e.event);
    expect(events).toContain("job.enqueued");
    expect(events).toContain("job.started");
    expect(events).toContain("job.done");
  });

  it("chặn việc chứa hành động bị cấm: trạng thái blocked, không chạy worker", async () => {
    const { kernel, journal } = makeKernel();
    await kernel.enqueue({
      title: "Việc nguy hiểm",
      kind: "shell",
      commandLine: "rm -rf /tmp/x",
    });
    const summaries = await kernel.runHeartbeat(1);
    expect(summaries[0]?.blocked).toBe(1);
    expect(summaries[0]?.ran).toBe(0);

    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("blocked");
    expect(jobs[0]?.blockedReason).toContain("rm -rf");
    expect(journal.entries.map((e) => e.event)).toContain("job.blocked");
  });

  it("việc worker báo lỗi chuyển sang failed, không làm sập chu kỳ", async () => {
    const { kernel } = makeKernel();
    await kernel.enqueue({ title: "Sẽ lỗi", kind: "mock", commandLine: "mock-fail" });
    await kernel.enqueue({ title: "Sẽ xong", kind: "mock", commandLine: "date" });
    const summaries = await kernel.runHeartbeat(1);
    expect(summaries[0]?.ran).toBe(2);
    expect(summaries[0]?.failed).toBe(1);
    const statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["failed", "done"]);
  });

  it("trần mỗi chu kỳ: việc thừa chờ sang chu kỳ sau", async () => {
    const config = { ...defaultPolicyConfig, maxJobsPerCycle: 1 };
    const { kernel } = makeKernel(config);
    await kernel.enqueue({ title: "Một", kind: "mock", commandLine: "date" });
    await kernel.enqueue({ title: "Hai", kind: "mock", commandLine: "date" });
    const summaries = await kernel.runHeartbeat(2);
    expect(summaries.map((s) => s.ran)).toEqual([1, 1]);
    const statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["done", "done"]);
  });
});

describe("Kernel — công tắc dừng khẩn cấp STOP", () => {
  it("STOP bật: heartbeat dừng ngay, việc vẫn nguyên trạng queued", async () => {
    const { kernel, journal, stop } = makeKernel();
    await kernel.enqueue({ title: "Chờ", kind: "mock", commandLine: "date" });
    stop.stopped = true;
    const summaries = await kernel.runHeartbeat(3);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.halted).toBe(true);
    expect((await kernel.listJobs())[0]?.status).toBe("queued");
    expect(journal.entries.map((e) => e.event)).toContain("kernel.halted");
  });

  it("status() phản ánh đúng STOP và số đếm theo trạng thái", async () => {
    const { kernel, stop } = makeKernel();
    await kernel.enqueue({ title: "A", kind: "mock", commandLine: "date" });
    await kernel.runHeartbeat(1);
    stop.stopped = true;
    const status = await kernel.status();
    expect(status.stopped).toBe(true);
    expect(status.total).toBe(1);
    expect(status.counts.done).toBe(1);
  });
});

describe("Kernel — độ ưu tiên việc", () => {
  it("chạy việc ưu tiên cao trước; cùng ưu tiên thì việc nạp trước chạy trước", async () => {
    const { kernel, journal } = makeKernel();
    await kernel.enqueue({ title: "Thấp", kind: "mock", commandLine: "date", priority: 0 });
    await kernel.enqueue({ title: "Cao", kind: "mock", commandLine: "date", priority: 9 });
    await kernel.enqueue({ title: "Cũng cao", kind: "mock", commandLine: "date", priority: 9 });
    await kernel.runHeartbeat(1);
    const started = journal.entries
      .filter((e) => e.event === "job.started")
      .map((e) => e.message);
    expect(started).toEqual([
      "Worker bắt đầu: Cao",
      "Worker bắt đầu: Cũng cao",
      "Worker bắt đầu: Thấp",
    ]);
    const statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["done", "done", "done"]);
  });
});

describe("Kernel — thử lại việc failed", () => {
  it("còn lượt thử thì quay lại queued kèm số lần đã thử; hết lượt thì giữ failed", async () => {
    const { kernel, journal } = makeKernel();
    await kernel.enqueue({
      title: "Luôn lỗi",
      kind: "mock",
      commandLine: "mock-fail",
      maxRetries: 2,
    });

    await kernel.runHeartbeat(1);
    let job = (await kernel.listJobs())[0];
    expect(job?.status).toBe("queued");
    expect(job?.attempts).toBe(1);

    await kernel.runHeartbeat(1);
    job = (await kernel.listJobs())[0];
    expect(job?.status).toBe("queued");
    expect(job?.attempts).toBe(2);

    await kernel.runHeartbeat(1);
    job = (await kernel.listJobs())[0];
    expect(job?.status).toBe("failed");
    expect(job?.attempts).toBe(2);

    const events = journal.entries.map((e) => e.event);
    expect(events.filter((e) => e === "job.failed")).toHaveLength(3);
    expect(events.filter((e) => e === "job.retry")).toHaveLength(2);
  });

  it("việc thử lại thành công ở lượt sau thì sang done", async () => {
    const flaky = new FlakyWorker(1);
    const { kernel } = makeKernel(defaultPolicyConfig, {
      shell: flaky,
      mock: flaky,
    });
    await kernel.enqueue({
      title: "Chập chờn",
      kind: "mock",
      commandLine: "date",
      maxRetries: 1,
    });
    await kernel.runHeartbeat(2);
    const job = (await kernel.listJobs())[0];
    expect(job?.status).toBe("done");
    expect(job?.attempts).toBe(1);
  });

  it("việc agent cũng tôn trọng cơ chế thử lại: lỗi một lần rồi thành công thì done", async () => {
    const flaky = new FlakyWorker(1);
    const { kernel } = makeKernel(defaultPolicyConfig, { agent: flaky });
    await kernel.enqueue({
      title: "Hỏi agent",
      kind: "agent",
      commandLine: "Tóm tắt tình hình nhà máy",
      maxRetries: 1,
    });
    await kernel.runHeartbeat(2);
    const job = (await kernel.listJobs())[0];
    expect(job?.status).toBe("done");
    expect(job?.attempts).toBe(1);
  });

  it("mặc định maxRetries 0: failed là trạng thái cuối, không tự xếp lại", async () => {
    const { kernel, journal } = makeKernel();
    await kernel.enqueue({ title: "Lỗi hẳn", kind: "mock", commandLine: "mock-fail" });
    await kernel.runHeartbeat(2);
    const job = (await kernel.listJobs())[0];
    expect(job?.status).toBe("failed");
    expect(job?.attempts).toBe(0);
    const events = journal.entries.map((e) => e.event);
    expect(events.filter((e) => e === "job.started")).toHaveLength(1);
    expect(events).not.toContain("job.retry");
  });
});

describe("Kernel — việc loại agent (worker agent)", () => {
  it("giao đúng prompt nguyên văn cho worker agent và việc sang done kèm đầu ra", async () => {
    const recorder = new PromptRecordingWorker();
    const { kernel } = makeKernel(defaultPolicyConfig, { agent: recorder });
    await kernel.enqueue({
      title: "Hỏi agent",
      kind: "agent",
      commandLine: "Tóm tắt doanh thu tháng 11 cho chủ",
    });
    const summaries = await kernel.runHeartbeat(1);
    expect(summaries[0]?.ran).toBe(1);
    expect(recorder.receivedPrompts).toEqual([
      "Tóm tắt doanh thu tháng 11 cho chủ",
    ]);
    const job = (await kernel.listJobs())[0];
    expect(job?.status).toBe("done");
    expect(job?.output).toContain("Tóm tắt doanh thu tháng 11 cho chủ");
  });
});

describe("Kernel — phụ thuộc việc (dependsOn)", () => {
  it("chuỗi A→B→C chạy đúng thứ tự qua các chu kỳ; chờ phụ thuộc không phải lỗi", async () => {
    const { kernel, journal } = makeKernel();
    const a = await kernel.enqueue({ title: "Bước A", kind: "mock", commandLine: "date" });
    const b = await kernel.enqueue({
      title: "Bước B",
      kind: "mock",
      commandLine: "date",
      dependsOn: [a.id],
    });
    const c = await kernel.enqueue({
      title: "Bước C",
      kind: "mock",
      commandLine: "date",
      dependsOn: [b.id],
    });
    expect(b.dependsOn).toEqual([a.id]);
    expect(c.dependsOn).toEqual([b.id]);

    // Chu kỳ 1: chỉ A đủ phụ thuộc — B và C ở yên queued, không bị chặn.
    const s1 = await kernel.runHeartbeat(1);
    expect(s1[0]?.ran).toBe(1);
    expect(s1[0]?.blocked).toBe(0);
    let statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["done", "queued", "queued"]);

    await kernel.runHeartbeat(1);
    statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["done", "done", "queued"]);

    await kernel.runHeartbeat(1);
    statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["done", "done", "done"]);

    const started = journal.entries
      .filter((e) => e.event === "job.started")
      .map((e) => e.message);
    expect(started).toEqual([
      "Worker bắt đầu: Bước A",
      "Worker bắt đầu: Bước B",
      "Worker bắt đầu: Bước C",
    ]);
    // Không một sự kiện chặn nào xảy ra trong suốt chuỗi chạy đúng.
    expect(journal.entries.map((e) => e.event)).not.toContain("job.blocked");
  });

  it("phụ thuộc failed → việc con bị blocked kèm lý do, và chặn xếp tầng sang việc cháu", async () => {
    const { kernel, journal } = makeKernel();
    const a = await kernel.enqueue({ title: "Bước A", kind: "mock", commandLine: "mock-fail" });
    const b = await kernel.enqueue({
      title: "Bước B",
      kind: "mock",
      commandLine: "date",
      dependsOn: [a.id],
    });
    const c = await kernel.enqueue({
      title: "Bước C",
      kind: "mock",
      commandLine: "date",
      dependsOn: [b.id],
    });

    const s1 = await kernel.runHeartbeat(1);
    expect(s1[0]?.failed).toBe(1);
    expect(s1[0]?.blocked).toBe(0);
    let statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["failed", "queued", "queued"]);

    // Chu kỳ 2: bước quét chặn B vì A failed, rồi xếp tầng chặn luôn C vì B blocked.
    const s2 = await kernel.runHeartbeat(1);
    expect(s2[0]?.ran).toBe(0);
    expect(s2[0]?.blocked).toBe(2);
    const jobs = await kernel.listJobs();
    expect(jobs.map((j) => j.status)).toEqual(["failed", "blocked", "blocked"]);
    expect(jobs[1]?.blockedReason).toContain("Bước A");
    expect(jobs[1]?.blockedReason).toContain("failed");
    expect(jobs[2]?.blockedReason).toContain("Bước B");
    expect(jobs[2]?.blockedReason).toContain("blocked");

    const blockedEvents = journal.entries.filter((e) => e.event === "job.blocked");
    expect(blockedEvents.map((e) => e.jobId)).toEqual([b.id, c.id]);
    expect(blockedEvents[0]?.message).toContain("Bước A");

    // Trạng thái cuối ổn định: chạy thêm chu kỳ không đổi gì, không treo.
    await kernel.runHeartbeat(1);
    statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["failed", "blocked", "blocked"]);
  });

  it("phụ thuộc bị cổng chính sách chặn → việc con cũng bị blocked kèm lý do phụ thuộc", async () => {
    const { kernel } = makeKernel();
    const a = await kernel.enqueue({
      title: "Việc dọn dẹp",
      kind: "shell",
      commandLine: "rm -rf /tmp/x",
    });
    await kernel.enqueue({
      title: "Việc con sạch",
      kind: "mock",
      commandLine: "date",
      dependsOn: [a.id],
    });
    await kernel.runHeartbeat(2);
    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("blocked");
    expect(jobs[0]?.blockedReason).toContain("rm -rf");
    expect(jobs[1]?.status).toBe("blocked");
    // Lý do của việc con là lý do PHỤ THUỘC (nêu việc cha), không phải mẫu cấm.
    expect(jobs[1]?.blockedReason).toContain("Việc dọn dẹp");
    expect(jobs[1]?.blockedReason).toContain("blocked");
    expect(jobs[1]?.blockedReason).not.toContain("bị cấm");
  });

  it("nhiều phụ thuộc: phải ĐỦ mọi phụ thuộc mới chạy; id liệt kê trùng được khử", async () => {
    const { kernel } = makeKernel();
    const a = await kernel.enqueue({ title: "Nguồn 1", kind: "mock", commandLine: "date" });
    const b = await kernel.enqueue({ title: "Nguồn 2", kind: "mock", commandLine: "date" });
    const c = await kernel.enqueue({
      title: "Tổng hợp",
      kind: "mock",
      commandLine: "date",
      dependsOn: [a.id, a.id, b.id],
    });
    expect(c.dependsOn).toEqual([a.id, b.id]);

    // Chu kỳ 1 chạy cả hai việc nguồn (trần 4 việc) nhưng việc tổng hợp vẫn chờ.
    const s1 = await kernel.runHeartbeat(1);
    expect(s1[0]?.ran).toBe(2);
    let statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["done", "done", "queued"]);

    await kernel.runHeartbeat(1);
    statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["done", "done", "done"]);
  });

  it("nạp việc với id phụ thuộc không tồn tại bị từ chối ngay", async () => {
    const { kernel } = makeKernel();
    await expect(
      kernel.enqueue({
        title: "Mồ côi",
        kind: "mock",
        commandLine: "date",
        dependsOn: ["job-999"],
      }),
    ).rejects.toThrow("job-999");
    expect(await kernel.listJobs()).toHaveLength(0);
  });

  it("cổng chính sách vẫn quét chính việc con: lệnh cấm của việc con bị chặn theo mẫu cấm", async () => {
    const { kernel } = makeKernel();
    const a = await kernel.enqueue({ title: "Việc cha sạch", kind: "mock", commandLine: "date" });
    await kernel.enqueue({
      title: "Việc con nguy hiểm",
      kind: "shell",
      commandLine: "rm -rf /tmp/x",
      dependsOn: [a.id],
    });
    await kernel.runHeartbeat(2);
    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("done");
    expect(jobs[1]?.status).toBe("blocked");
    expect(jobs[1]?.blockedReason).toContain("bị cấm");
    expect(jobs[1]?.blockedReason).toContain("rm -rf");
  });

  it("phụ thuộc còn lượt thử lại thì việc con chờ tiếp; hết lượt (failed hẳn) mới bị chặn", async () => {
    const { kernel } = makeKernel();
    const a = await kernel.enqueue({
      title: "Chập chờn",
      kind: "mock",
      commandLine: "mock-fail",
      maxRetries: 1,
    });
    await kernel.enqueue({
      title: "Việc con",
      kind: "mock",
      commandLine: "date",
      dependsOn: [a.id],
    });

    // Chu kỳ 1: A lỗi lần đầu → còn lượt, quay lại queued; con vẫn chờ.
    await kernel.runHeartbeat(1);
    let statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["queued", "queued"]);

    // Chu kỳ 2: A lỗi lần cuối → failed hẳn; con vẫn chưa bị chặn trong chu kỳ này.
    await kernel.runHeartbeat(1);
    statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["failed", "queued"]);

    // Chu kỳ 3: bước quét thấy A đã failed → chặn con kèm lý do.
    await kernel.runHeartbeat(1);
    const jobs = await kernel.listJobs();
    expect(jobs[1]?.status).toBe("blocked");
    expect(jobs[1]?.blockedReason).toContain("Chập chờn");
    expect(jobs[1]?.blockedReason).toContain("failed");
  });
});

describe("Kernel — chế độ chạy nền serve", () => {
  it("nhận cả việc được nạp vào GIỮA lúc đang chạy, ở chu kỳ kế tiếp", async () => {
    const holder: { kernel: Kernel | null } = { kernel: null };
    const { sleeper } = scriptedSleeper(async (call) => {
      // Lần nghỉ đầu tiên (sau chu kỳ 1): một việc mới được nạp vào hàng đợi
      // từ "bên ngoài" trong lúc serve vẫn đang chạy.
      if (call === 1 && holder.kernel) {
        await holder.kernel.enqueue({
          title: "Nạp giữa chừng",
          kind: "mock",
          commandLine: "uptime",
        });
      }
    });
    const { kernel, journal } = makeKernel(
      defaultPolicyConfig,
      undefined,
      sleeper,
    );
    holder.kernel = kernel;
    await kernel.enqueue({ title: "Có từ đầu", kind: "mock", commandLine: "date" });

    const summary = await kernel.serve({ intervalMs: 10, maxCycles: 3 });
    expect(summary.endReason).toBe("maxcycles");
    expect(summary.cyclesRun).toBe(3);
    expect(summary.ran).toBe(2);
    const statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["done", "done"]);

    const events = journal.entries.map((e) => e.event);
    expect(events).toContain("serve.started");
    expect(events).toContain("serve.ended.maxcycles");
    // Việc nạp giữa chừng xuất hiện SAU khi chu kỳ 1 đã kết thúc.
    const idxCycle1End = events.indexOf("cycle.end");
    const idxEnqueuedLate = events.lastIndexOf("job.enqueued");
    expect(idxEnqueuedLate).toBeGreaterThan(idxCycle1End);
  });

  it("STOP bật ngay giữa chu kỳ: chu kỳ hiện tại chạy xong gọn gàng rồi vòng lặp dừng, không ngủ thêm", async () => {
    const store = new MemStore();
    const journal = new MemJournal();
    const stop = new MemStop();
    let counter = 0;
    const { sleeper, calls } = scriptedSleeper(() => {});
    const kernel = new Kernel({
      store,
      journal,
      stopSignal: stop,
      workers: { mock: new StopFlippingWorker(stop) },
      clock: fixedClock,
      idGen: { next: () => `job-${(counter += 1)}` },
      sleeper,
      config: { ...defaultPolicyConfig, maxJobsPerCycle: 1 },
    });
    await kernel.enqueue({ title: "Việc một", kind: "mock", commandLine: "date" });
    await kernel.enqueue({ title: "Việc hai", kind: "mock", commandLine: "date" });

    const summary = await kernel.serve({ intervalMs: 10, maxCycles: 10 });
    expect(summary.endReason).toBe("stop");
    expect(summary.cyclesRun).toBe(1);
    expect(summary.ran).toBe(1);
    // Dừng ngay sau chu kỳ — không ngủ chờ chu kỳ mới nào nữa.
    expect(calls).toEqual([]);
    const statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["done", "queued"]);
    const events = journal.entries.map((e) => e.event);
    expect(events).toContain("serve.ended.stop");
    expect(events).not.toContain("serve.ended.maxcycles");
  });

  it("STOP bật trong lúc nghỉ giữa hai chu kỳ: chu kỳ kế tiếp bị chặn ngay ở nhịp đầu", async () => {
    const holder: { stop: MemStop | null } = { stop: null };
    const { sleeper } = scriptedSleeper(() => {
      if (holder.stop) {
        holder.stop.stopped = true;
      }
    });
    const { kernel, journal, stop } = makeKernel(
      defaultPolicyConfig,
      undefined,
      sleeper,
    );
    holder.stop = stop;
    await kernel.enqueue({ title: "Việc", kind: "mock", commandLine: "date" });

    const summary = await kernel.serve({ intervalMs: 10, maxCycles: 10 });
    expect(summary.endReason).toBe("stop");
    // Chu kỳ 1 chạy xong việc; chu kỳ 2 bị kernel.halted chặn ngay.
    expect(summary.cyclesRun).toBe(2);
    expect(summary.ran).toBe(1);
    const events = journal.entries.map((e) => e.event);
    expect(events).toContain("kernel.halted");
    expect(events).toContain("serve.ended.stop");
  });

  it("STOP bật sẵn từ đầu: serve kết thúc ngay ở chu kỳ đầu, việc giữ nguyên queued", async () => {
    const { kernel, journal, stop } = makeKernel();
    await kernel.enqueue({ title: "Chờ", kind: "mock", commandLine: "date" });
    stop.stopped = true;

    const summary = await kernel.serve({ intervalMs: 10, maxCycles: 5 });
    expect(summary.endReason).toBe("stop");
    expect(summary.cyclesRun).toBe(1);
    expect(summary.ran).toBe(0);
    expect((await kernel.listJobs())[0]?.status).toBe("queued");
    expect(journal.entries.map((e) => e.event)).toContain("serve.ended.stop");
  });

  it("đủ max-cycles thì dừng đúng số chu kỳ, chỉ ngủ GIỮA các chu kỳ", async () => {
    const { sleeper, calls } = scriptedSleeper(() => {});
    const { kernel, journal } = makeKernel(
      defaultPolicyConfig,
      undefined,
      sleeper,
    );

    const summary = await kernel.serve({ intervalMs: 250, maxCycles: 3 });
    expect(summary.endReason).toBe("maxcycles");
    expect(summary.cyclesRun).toBe(3);
    // 3 chu kỳ → đúng 2 lần ngủ, mỗi lần đúng interval; không ngủ sau chu kỳ cuối.
    expect(calls).toEqual([250, 250]);
    const events = journal.entries.map((e) => e.event);
    expect(events).toContain("serve.ended.maxcycles");
    expect(events).not.toContain("serve.ended.stop");
  });

  it("tổng hợp số liệu qua các chu kỳ; việc bị cấm chỉ bị chặn một lần", async () => {
    const { kernel } = makeKernel();
    await kernel.enqueue({
      title: "Cấm",
      kind: "shell",
      commandLine: "rm -rf /tmp/x",
    });
    await kernel.enqueue({ title: "Tốt", kind: "mock", commandLine: "date" });

    const summary = await kernel.serve({ intervalMs: 0, maxCycles: 2 });
    expect(summary.cyclesRun).toBe(2);
    expect(summary.ran).toBe(1);
    expect(summary.blocked).toBe(1);
    expect(summary.failed).toBe(0);
    const statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["blocked", "done"]);
  });
});

describe("Kernel — việc định kỳ (recurring)", () => {
  it("chưa tới hẹn thì ở yên queued không chạy, không lỗi; tới hẹn thì chạy và hẹn kế tiếp đúng khoảng", async () => {
    const clock = new MutableClock("2026-11-28T00:00:00.000Z");
    const { kernel, journal } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
    );
    const job = await kernel.enqueue({
      title: "Quét định kỳ",
      kind: "mock",
      commandLine: "date",
      everyMs: 60_000,
    });
    expect(job.everyMs).toBe(60_000);
    // Mới nạp là tới hẹn ngay: lần chạy đầu ở chu kỳ đầu tiên.
    expect(job.nextRunAt).toBe("2026-11-28T00:00:00.000Z");

    // Chu kỳ 1: chạy xong → tự xếp lịch lại, hẹn kế tiếp = hoàn thành + 60s.
    const s1 = await kernel.runHeartbeat(1);
    expect(s1[0]?.ran).toBe(1);
    let current = (await kernel.listJobs())[0];
    expect(current?.status).toBe("queued");
    expect(current?.nextRunAt).toBe("2026-11-28T00:01:00.000Z");
    const rescheduled = journal.entries.filter(
      (e) => e.event === "job.rescheduled",
    );
    expect(rescheduled).toHaveLength(1);
    expect(rescheduled[0]?.jobId).toBe(job.id);
    expect(rescheduled[0]?.message).toContain("2026-11-28T00:01:00.000Z");

    // Trôi +30s: chưa tới hẹn — chu kỳ vẫn chạy nhưng việc không được
    // nhận, tính là hoãn chứ không phải lỗi, trạng thái nguyên queued.
    clock.advanceMs(30_000);
    const s2 = await kernel.runHeartbeat(1);
    expect(s2[0]?.ran).toBe(0);
    expect(s2[0]?.failed).toBe(0);
    expect(s2[0]?.blocked).toBe(0);
    expect(s2[0]?.deferred).toBe(1);
    current = (await kernel.listJobs())[0];
    expect(current?.status).toBe("queued");
    expect(
      journal.entries.filter((e) => e.event === "job.started"),
    ).toHaveLength(1);

    // Trôi thêm +30s = đúng hẹn: chạy lần 2, hẹn kế tiếp lại đúng +60s
    // tính từ lúc hoàn thành lần này (00:01:00 → 00:02:00).
    clock.advanceMs(30_000);
    const s3 = await kernel.runHeartbeat(1);
    expect(s3[0]?.ran).toBe(1);
    current = (await kernel.listJobs())[0];
    expect(current?.status).toBe("queued");
    expect(current?.nextRunAt).toBe("2026-11-28T00:02:00.000Z");
    expect(
      journal.entries.filter((e) => e.event === "job.started"),
    ).toHaveLength(2);
    expect(
      journal.entries.filter((e) => e.event === "job.rescheduled"),
    ).toHaveLength(2);
  });

  it("failed còn lượt thử thì thử lại như việc thường; hết lượt thì dừng hẳn ở failed, không xếp lịch lại", async () => {
    const clock = new MutableClock("2026-11-28T00:00:00.000Z");
    const { kernel, journal } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
    );
    await kernel.enqueue({
      title: "Định kỳ hay lỗi",
      kind: "mock",
      commandLine: "mock-fail",
      everyMs: 60_000,
      maxRetries: 1,
    });

    // Lần 1 failed nhưng còn lượt thử → quay lại queued theo cơ chế cũ.
    await kernel.runHeartbeat(1);
    let job = (await kernel.listJobs())[0];
    expect(job?.status).toBe("queued");
    expect(job?.attempts).toBe(1);

    // Lần 2 failed: hết lượt → failed hẳn. Dù là việc định kỳ cũng KHÔNG
    // được xếp lịch lại, và nhật ký ghi rõ điều đó.
    await kernel.runHeartbeat(1);
    job = (await kernel.listJobs())[0];
    expect(job?.status).toBe("failed");
    expect(job?.attempts).toBe(1);
    const events = journal.entries.map((e) => e.event);
    expect(events).not.toContain("job.rescheduled");
    expect(events).toContain("job.reschedule.skipped");

    // Thời gian trôi qua cả mốc hẹn kế tiếp cũng không sống lại.
    clock.advanceMs(120_000);
    const s = await kernel.runHeartbeat(1);
    expect(s[0]?.ran).toBe(0);
    expect((await kernel.listJobs())[0]?.status).toBe("failed");
    expect(
      journal.entries.filter((e) => e.event === "job.started"),
    ).toHaveLength(2);
  });

  it("việc định kỳ không có lượt thử lại: failed một lần là dừng hẳn", async () => {
    const clock = new MutableClock("2026-11-28T00:00:00.000Z");
    const { kernel, journal } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
    );
    await kernel.enqueue({
      title: "Định kỳ lỗi ngay",
      kind: "mock",
      commandLine: "mock-fail",
      everyMs: 5_000,
    });
    await kernel.runHeartbeat(1);
    expect((await kernel.listJobs())[0]?.status).toBe("failed");
    const events = journal.entries.map((e) => e.event);
    expect(events).toContain("job.reschedule.skipped");
    expect(events).not.toContain("job.rescheduled");

    clock.advanceMs(60_000);
    const s = await kernel.runHeartbeat(1);
    expect(s[0]?.ran).toBe(0);
    expect((await kernel.listJobs())[0]?.status).toBe("failed");
  });

  it("STOP thắng tuyệt đối cả với việc định kỳ đã quá hẹn", async () => {
    const clock = new MutableClock("2026-11-28T00:00:00.000Z");
    const { kernel, journal, stop } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
    );
    await kernel.enqueue({
      title: "Định kỳ 1 giây",
      kind: "mock",
      commandLine: "date",
      everyMs: 1_000,
    });
    await kernel.runHeartbeat(1);
    expect(
      journal.entries.filter((e) => e.event === "job.started"),
    ).toHaveLength(1);

    // Đã quá hẹn lần kế tiếp nhưng STOP đang bật: không chạy thêm lần nào.
    clock.advanceMs(5_000);
    stop.stopped = true;
    const s = await kernel.runHeartbeat(1);
    expect(s[0]?.halted).toBe(true);
    expect(s[0]?.ran).toBe(0);
    expect((await kernel.listJobs())[0]?.status).toBe("queued");
    expect(
      journal.entries.filter((e) => e.event === "job.started"),
    ).toHaveLength(1);
  });

  it("khoảng lặp không hợp lệ bị từ chối; việc thường không mang lịch lặp và không tự xếp lại", async () => {
    const { kernel } = makeKernel();
    await expect(
      kernel.enqueue({
        title: "Sai khoảng",
        kind: "mock",
        commandLine: "date",
        everyMs: 0,
      }),
    ).rejects.toThrow("Khoảng lặp");
    await expect(
      kernel.enqueue({
        title: "Sai khoảng âm",
        kind: "mock",
        commandLine: "date",
        everyMs: -5,
      }),
    ).rejects.toThrow("Khoảng lặp");

    const normal = await kernel.enqueue({
      title: "Việc thường",
      kind: "mock",
      commandLine: "date",
    });
    expect(normal.everyMs).toBeNull();
    expect(normal.nextRunAt).toBeNull();
    await kernel.runHeartbeat(1);
    // Chỉ việc thường ở trong hàng đợi (hai lần nạp sai đều bị từ chối),
    // và nó kết thúc hẳn ở done như trước.
    const jobs = await kernel.listJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.status).toBe("done");
  });
});

describe("Kernel — lịch theo giờ tường (wall-clock: --at / --daily)", () => {
  it("--at: chưa tới mốc thì ở yên queued (hoãn, không lỗi); tới mốc chạy đúng một lần rồi done hẳn", async () => {
    const clock = new MutableClock("2026-11-28T08:00:00.000Z");
    const { kernel, journal } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
      "UTC",
    );
    const job = await kernel.enqueue({
      title: "Báo cáo 9 giờ",
      kind: "mock",
      commandLine: "date",
      runAt: "2026-11-28T09:00:00.000Z",
    });
    expect(job.runAt).toBe("2026-11-28T09:00:00.000Z");
    expect(job.dailyAt).toBeNull();
    expect(job.everyMs).toBeNull();
    expect(job.nextRunAt).toBe("2026-11-28T09:00:00.000Z");

    // Chưa tới mốc: chu kỳ chạy nhưng việc không được nhận.
    const s1 = await kernel.runHeartbeat(1);
    expect(s1[0]?.ran).toBe(0);
    expect(s1[0]?.failed).toBe(0);
    expect(s1[0]?.deferred).toBe(1);
    expect((await kernel.listJobs())[0]?.status).toBe("queued");

    // Trôi tới 08:59: vẫn chưa chạy.
    clock.advanceMs(59 * 60_000);
    const s2 = await kernel.runHeartbeat(1);
    expect(s2[0]?.ran).toBe(0);
    expect(
      journal.entries.filter((e) => e.event === "job.started"),
    ).toHaveLength(0);

    // Đúng mốc 09:00: chạy một lần, done hẳn — không xếp lịch lại kiểu
    // nào (không job.rescheduled, không job.rescheduled.wallclock).
    clock.advanceMs(60_000);
    const s3 = await kernel.runHeartbeat(1);
    expect(s3[0]?.ran).toBe(1);
    const done = (await kernel.listJobs())[0];
    expect(done?.status).toBe("done");
    const events = journal.entries.map((e) => e.event);
    expect(events).not.toContain("job.rescheduled");
    expect(events).not.toContain("job.rescheduled.wallclock");

    // Chu kỳ sau cũng không chạy lại.
    clock.advanceMs(3_600_000);
    const s4 = await kernel.runHeartbeat(1);
    expect(s4[0]?.ran).toBe(0);
    expect((await kernel.listJobs())[0]?.status).toBe("done");
    expect(
      journal.entries.filter((e) => e.event === "job.started"),
    ).toHaveLength(1);
  });

  it("--at ở quá khứ lúc nạp: coi như đã tới hẹn, chạy ngay ở chu kỳ đầu tiên", async () => {
    const clock = new MutableClock("2026-11-28T08:00:00.000Z");
    const { kernel } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
      "UTC",
    );
    await kernel.enqueue({
      title: "Mốc đã qua",
      kind: "mock",
      commandLine: "date",
      runAt: "2026-11-28T07:00:00.000Z",
    });
    const s = await kernel.runHeartbeat(1);
    expect(s[0]?.ran).toBe(1);
    expect((await kernel.listJobs())[0]?.status).toBe("done");
  });

  it("--daily: hẹn hôm nay nếu chưa qua giờ; chạy xong xếp lịch sang ngày mai cùng giờ (sự kiện wallclock)", async () => {
    const clock = new MutableClock("2026-11-28T08:30:00.000Z");
    const { kernel, journal } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
      "UTC",
    );
    const job = await kernel.enqueue({
      title: "Việc 9 giờ sáng",
      kind: "mock",
      commandLine: "date",
      dailyAt: "09:00",
    });
    expect(job.dailyAt).toBe("09:00");
    expect(job.runAt).toBeNull();
    expect(job.nextRunAt).toBe("2026-11-28T09:00:00.000Z");

    // 08:30 chưa tới giờ: hoãn.
    const s1 = await kernel.runHeartbeat(1);
    expect(s1[0]?.ran).toBe(0);
    expect(s1[0]?.deferred).toBe(1);

    // 09:00: chạy; xong thì quay lại queued với hẹn = mai 09:00, và
    // nhật ký có sự kiện RIÊNG job.rescheduled.wallclock.
    clock.advanceMs(30 * 60_000);
    const s2 = await kernel.runHeartbeat(1);
    expect(s2[0]?.ran).toBe(1);
    let current = (await kernel.listJobs())[0];
    expect(current?.status).toBe("queued");
    expect(current?.nextRunAt).toBe("2026-11-29T09:00:00.000Z");
    const wallclockEvents = journal.entries.filter(
      (e) => e.event === "job.rescheduled.wallclock",
    );
    expect(wallclockEvents).toHaveLength(1);
    expect(wallclockEvents[0]?.jobId).toBe(job.id);
    expect(wallclockEvents[0]?.message).toContain("2026-11-29T09:00:00.000Z");
    expect(
      journal.entries.filter((e) => e.event === "job.rescheduled"),
    ).toHaveLength(0);

    // Sang ngày mai đúng giờ: chạy lần 2, hẹn lại nhảy thêm một ngày.
    clock.advanceMs(24 * 3_600_000);
    const s3 = await kernel.runHeartbeat(1);
    expect(s3[0]?.ran).toBe(1);
    current = (await kernel.listJobs())[0];
    expect(current?.nextRunAt).toBe("2026-11-30T09:00:00.000Z");
    expect(
      journal.entries.filter((e) => e.event === "job.started"),
    ).toHaveLength(2);
  });

  it("--daily nạp sau giờ hẹn: lần đầu là ngày mai; xếp lịch lại qua biên năm", async () => {
    const clock = new MutableClock("2026-12-31T10:00:00.000Z");
    const { kernel } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
      "UTC",
    );
    const job = await kernel.enqueue({
      title: "Việc cuối năm",
      kind: "mock",
      commandLine: "date",
      dailyAt: "09:00",
    });
    // 10:00 ngày 31/12 đã qua 09:00 → lần đầu là 09:00 ngày 1/1/2027.
    expect(job.nextRunAt).toBe("2027-01-01T09:00:00.000Z");
    const s1 = await kernel.runHeartbeat(1);
    expect(s1[0]?.ran).toBe(0);

    clock.advanceMs(23 * 3_600_000);
    const s2 = await kernel.runHeartbeat(1);
    expect(s2[0]?.ran).toBe(1);
    expect((await kernel.listJobs())[0]?.nextRunAt).toBe(
      "2027-01-02T09:00:00.000Z",
    );
  });

  it("--daily tính theo múi giờ của tiến trình (Asia/Tokyo), không theo UTC", async () => {
    // 00:30Z = 09:30 giờ Tokyo ngày 28/11: hẹn 10:00 Tokyo = 01:00Z.
    const clock = new MutableClock("2026-11-28T00:30:00.000Z");
    const { kernel } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
      "Asia/Tokyo",
    );
    const job = await kernel.enqueue({
      title: "Việc 10 giờ Tokyo",
      kind: "mock",
      commandLine: "date",
      dailyAt: "10:00",
    });
    expect(job.nextRunAt).toBe("2026-11-28T01:00:00.000Z");
    clock.advanceMs(30 * 60_000);
    const s = await kernel.runHeartbeat(1);
    expect(s[0]?.ran).toBe(1);
    // Xong lúc 10:00 Tokyo → hẹn kế là 10:00 Tokyo mai = 01:00Z mai.
    expect((await kernel.listJobs())[0]?.nextRunAt).toBe(
      "2026-11-29T01:00:00.000Z",
    );
  });

  it("--daily failed: còn lượt thì thử lại như thường; hết lượt thì dừng hẳn, ghi job.reschedule.skipped", async () => {
    const clock = new MutableClock("2026-11-28T09:00:00.000Z");
    const { kernel, journal } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
      "UTC",
    );
    await kernel.enqueue({
      title: "Hằng ngày hay lỗi",
      kind: "mock",
      commandLine: "mock-fail",
      dailyAt: "09:00",
      maxRetries: 1,
    });
    // Đúng giờ hẹn ngay khi nạp: lần 1 failed, còn lượt → quay lại queued.
    await kernel.runHeartbeat(1);
    let job = (await kernel.listJobs())[0];
    expect(job?.status).toBe("queued");
    expect(job?.attempts).toBe(1);

    // Lần 2 failed: hết lượt → failed hẳn, KHÔNG xếp lịch wallclock.
    await kernel.runHeartbeat(1);
    job = (await kernel.listJobs())[0];
    expect(job?.status).toBe("failed");
    const events = journal.entries.map((e) => e.event);
    expect(events).toContain("job.reschedule.skipped");
    expect(events).not.toContain("job.rescheduled.wallclock");

    // Sang ngày mai cũng không sống lại.
    clock.advanceMs(24 * 3_600_000);
    const s = await kernel.runHeartbeat(1);
    expect(s[0]?.ran).toBe(0);
    expect((await kernel.listJobs())[0]?.status).toBe("failed");
  });

  it("xung đột lịch và lịch sai dạng bị từ chối ngay lúc tạo với lý do rõ", async () => {
    const { kernel } = makeKernel();
    await expect(
      kernel.enqueue({
        title: "Trùng every + at",
        kind: "mock",
        commandLine: "date",
        everyMs: 60_000,
        runAt: "2026-11-29T09:00:00.000Z",
      }),
    ).rejects.toThrow("Xung đột lịch");
    await expect(
      kernel.enqueue({
        title: "Trùng every + daily",
        kind: "mock",
        commandLine: "date",
        everyMs: 60_000,
        dailyAt: "09:00",
      }),
    ).rejects.toThrow("Xung đột lịch");
    await expect(
      kernel.enqueue({
        title: "Trùng at + daily",
        kind: "mock",
        commandLine: "date",
        runAt: "2026-11-29T09:00:00.000Z",
        dailyAt: "09:00",
      }),
    ).rejects.toThrow("Xung đột lịch");
    await expect(
      kernel.enqueue({
        title: "Giờ sai dạng",
        kind: "mock",
        commandLine: "date",
        dailyAt: "9:00",
      }),
    ).rejects.toThrow("Giờ tường hằng ngày không hợp lệ");
    await expect(
      kernel.enqueue({
        title: "Mốc không đọc được",
        kind: "mock",
        commandLine: "date",
        runAt: "không-phải-thời-điểm",
      }),
    ).rejects.toThrow("Mốc giờ tường không hợp lệ");
    // Không lần nạp sai nào lọt vào hàng đợi.
    expect(await kernel.listJobs()).toHaveLength(0);
  });

  it("--weekly: lần đầu là thứ hẹn gần nhất; chạy xong xếp lịch sang tuần sau (cùng sự kiện wallclock)", async () => {
    // 28/11/2026 là Thứ bảy 08:00 UTC; hẹn Thứ hai (1) 09:00.
    const clock = new MutableClock("2026-11-28T08:00:00.000Z");
    const { kernel, journal } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
      "UTC",
    );
    const job = await kernel.enqueue({
      title: "Việc thứ hai",
      kind: "mock",
      commandLine: "date",
      weeklyDay: 1,
      weeklyAt: "09:00",
    });
    expect(job.weeklyDay).toBe(1);
    expect(job.weeklyAt).toBe("09:00");
    expect(job.dailyAt).toBeNull();
    expect(job.nextRunAt).toBe("2026-11-30T09:00:00.000Z");

    // Chưa tới thứ hai: hoãn, không lỗi.
    const s1 = await kernel.runHeartbeat(1);
    expect(s1[0]?.ran).toBe(0);
    expect(s1[0]?.deferred).toBe(1);

    // Tới thứ hai 09:00 (sau 2 ngày 1 giờ): chạy, xếp lịch sang thứ
    // hai tuần sau, nhật ký mang sự kiện job.rescheduled.wallclock.
    clock.advanceMs(49 * 3_600_000);
    const s2 = await kernel.runHeartbeat(1);
    expect(s2[0]?.ran).toBe(1);
    const current = (await kernel.listJobs())[0];
    expect(current?.status).toBe("queued");
    expect(current?.nextRunAt).toBe("2026-12-07T09:00:00.000Z");
    const wallclockEvents = journal.entries.filter(
      (e) => e.event === "job.rescheduled.wallclock",
    );
    expect(wallclockEvents).toHaveLength(1);
    expect(wallclockEvents[0]?.message).toContain("hằng tuần mon 09:00");
    expect(wallclockEvents[0]?.message).toContain("2026-12-07T09:00:00.000Z");
  });

  it("--monthly ngày 31: chạy 31/1 xong thì bỏ qua tháng 2, lần kế là 31/3", async () => {
    const clock = new MutableClock("2027-01-30T08:00:00.000Z");
    const { kernel, journal } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
      "UTC",
    );
    const job = await kernel.enqueue({
      title: "Việc ngày 31",
      kind: "mock",
      commandLine: "date",
      monthlyDay: 31,
      monthlyAt: "09:00",
    });
    expect(job.monthlyDay).toBe(31);
    expect(job.monthlyAt).toBe("09:00");
    expect(job.nextRunAt).toBe("2027-01-31T09:00:00.000Z");

    clock.advanceMs(25 * 3_600_000);
    const s = await kernel.runHeartbeat(1);
    expect(s[0]?.ran).toBe(1);
    const current = (await kernel.listJobs())[0];
    expect(current?.status).toBe("queued");
    // Tháng 2/2027 không có ngày 31: bỏ qua hẳn, KHÔNG kẹp về 28/2.
    expect(current?.nextRunAt).toBe("2027-03-31T09:00:00.000Z");
    const wallclockEvents = journal.entries.filter(
      (e) => e.event === "job.rescheduled.wallclock",
    );
    expect(wallclockEvents).toHaveLength(1);
    expect(wallclockEvents[0]?.message).toContain("hằng tháng ngày 31 09:00");
  });

  it("--cron: lần đầu là lần khớp kế tiếp; chưa tới thì hoãn; chạy xong xếp lịch sang lần khớp sau (cùng sự kiện wallclock)", async () => {
    const clock = new MutableClock("2026-11-28T08:10:00.000Z");
    const { kernel, journal } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
      "UTC",
    );
    const job = await kernel.enqueue({
      title: "Việc mỗi 30 phút",
      kind: "mock",
      commandLine: "date",
      cronExpr: "*/30 * * * *",
    });
    expect(job.cronExpr).toBe("*/30 * * * *");
    expect(job.dailyAt).toBeNull();
    expect(job.nextRunAt).toBe("2026-11-28T08:30:00.000Z");
    // Nhật ký nạp việc ghi rõ lịch cron + lần chạy đầu.
    const enqueued = journal.entries.find((e) => e.event === "job.enqueued");
    expect(enqueued?.message).toContain('lịch cron "*/30 * * * *"');
    expect(enqueued?.message).toContain("2026-11-28T08:30:00.000Z");

    // 08:10 chưa tới hẹn: hoãn, không lỗi.
    const s1 = await kernel.runHeartbeat(1);
    expect(s1[0]?.ran).toBe(0);
    expect(s1[0]?.deferred).toBe(1);

    // 08:30: chạy; xong thì quay lại queued với hẹn 09:00 (lần khớp
    // sau tuyệt đối sau lúc hoàn thành), sự kiện wallclock chung.
    clock.advanceMs(20 * 60_000);
    const s2 = await kernel.runHeartbeat(1);
    expect(s2[0]?.ran).toBe(1);
    const current = (await kernel.listJobs())[0];
    expect(current?.status).toBe("queued");
    expect(current?.nextRunAt).toBe("2026-11-28T09:00:00.000Z");
    const wallclockEvents = journal.entries.filter(
      (e) => e.event === "job.rescheduled.wallclock",
    );
    expect(wallclockEvents).toHaveLength(1);
    expect(wallclockEvents[0]?.jobId).toBe(job.id);
    expect(wallclockEvents[0]?.message).toContain(
      'lịch cron "*/30 * * * *"',
    );
    expect(wallclockEvents[0]?.message).toContain("2026-11-28T09:00:00.000Z");
    expect(
      journal.entries.filter((e) => e.event === "job.rescheduled"),
    ).toHaveLength(0);
  });

  it("--cron theo múi giờ của tiến trình (Asia/Tokyo) và biểu thức được chuẩn hoá khi lưu", async () => {
    // 00:30Z = 09:30 giờ Tokyo ngày 28/11: hẹn 10:00 Tokyo = 01:00Z.
    const clock = new MutableClock("2026-11-28T00:30:00.000Z");
    const { kernel } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
      "Asia/Tokyo",
    );
    const job = await kernel.enqueue({
      title: "Việc 10 giờ Tokyo theo cron",
      kind: "mock",
      commandLine: "date",
      cronExpr: "  0   10 * * * ",
    });
    expect(job.cronExpr).toBe("0 10 * * *");
    expect(job.nextRunAt).toBe("2026-11-28T01:00:00.000Z");
    clock.advanceMs(30 * 60_000);
    const s = await kernel.runHeartbeat(1);
    expect(s[0]?.ran).toBe(1);
    expect((await kernel.listJobs())[0]?.nextRunAt).toBe(
      "2026-11-29T01:00:00.000Z",
    );
  });

  it("--cron failed hết lượt: dừng hẳn ở failed, ghi job.reschedule.skipped như các lịch tường khác", async () => {
    // Nạp đúng phút khớp (08:30 với */30) để việc chạy ngay.
    const clock = new MutableClock("2026-11-28T08:30:00.000Z");
    const { kernel, journal } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
      "UTC",
    );
    await kernel.enqueue({
      title: "Cron hay lỗi",
      kind: "mock",
      commandLine: "mock-fail",
      cronExpr: "*/30 * * * *",
      maxRetries: 0,
    });
    await kernel.runHeartbeat(1);
    const job = (await kernel.listJobs())[0];
    expect(job?.status).toBe("failed");
    const events = journal.entries.map((e) => e.event);
    expect(events).toContain("job.reschedule.skipped");
    expect(events).not.toContain("job.rescheduled.wallclock");

    // Tới phút khớp kế tiếp cũng không sống lại.
    clock.advanceMs(30 * 60_000);
    const s = await kernel.runHeartbeat(1);
    expect(s[0]?.ran).toBe(0);
    expect((await kernel.listJobs())[0]?.status).toBe("failed");
  });

  it("--cron sai hoặc xung đột bị từ chối ngay lúc tạo với lý do nêu rõ trường sai", async () => {
    const { kernel } = makeKernel();
    await expect(
      kernel.enqueue({
        title: "Phút ngoài khoảng",
        kind: "mock",
        commandLine: "date",
        cronExpr: "61 * * * *",
      }),
    ).rejects.toThrow("trường phút (trường 1)");
    await expect(
      kernel.enqueue({
        title: "Thừa trường giây",
        kind: "mock",
        commandLine: "date",
        cronExpr: "0 0 9 * * *",
      }),
    ).rejects.toThrow("không có trường giây");
    await expect(
      kernel.enqueue({
        title: "Trùng cron + daily",
        kind: "mock",
        commandLine: "date",
        cronExpr: "0 9 * * *",
        dailyAt: "09:00",
      }),
    ).rejects.toThrow("Xung đột lịch");
    await expect(
      kernel.enqueue({
        title: "Trùng cron + every",
        kind: "mock",
        commandLine: "date",
        cronExpr: "0 9 * * *",
        everyMs: 60_000,
      }),
    ).rejects.toThrow("Xung đột lịch");
    // Không lần nạp sai nào lọt vào hàng đợi.
    expect(await kernel.listJobs()).toHaveLength(0);
  });

  it("--weekly failed hết lượt: dừng hẳn ở failed, ghi job.reschedule.skipped như --daily", async () => {
    // Nạp đúng phút hẹn (Thứ bảy 09:00) để việc chạy ngay.
    const clock = new MutableClock("2026-11-28T09:00:00.000Z");
    const { kernel, journal } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
      "UTC",
    );
    await kernel.enqueue({
      title: "Hằng tuần hay lỗi",
      kind: "mock",
      commandLine: "mock-fail",
      weeklyDay: 6,
      weeklyAt: "09:00",
      maxRetries: 0,
    });
    await kernel.runHeartbeat(1);
    const job = (await kernel.listJobs())[0];
    expect(job?.status).toBe("failed");
    const events = journal.entries.map((e) => e.event);
    expect(events).toContain("job.reschedule.skipped");
    expect(events).not.toContain("job.rescheduled.wallclock");
  });

  it("lịch tuần/tháng xung đột hoặc sai dạng bị từ chối ngay lúc tạo", async () => {
    const { kernel } = makeKernel();
    await expect(
      kernel.enqueue({
        title: "Trùng weekly + monthly",
        kind: "mock",
        commandLine: "date",
        weeklyDay: 1,
        weeklyAt: "09:00",
        monthlyDay: 15,
        monthlyAt: "09:00",
      }),
    ).rejects.toThrow("Xung đột lịch");
    await expect(
      kernel.enqueue({
        title: "Trùng weekly + daily",
        kind: "mock",
        commandLine: "date",
        weeklyDay: 1,
        weeklyAt: "09:00",
        dailyAt: "09:00",
      }),
    ).rejects.toThrow("Xung đột lịch");
    await expect(
      kernel.enqueue({
        title: "Trùng monthly + every",
        kind: "mock",
        commandLine: "date",
        monthlyDay: 15,
        monthlyAt: "09:00",
        everyMs: 60_000,
      }),
    ).rejects.toThrow("Xung đột lịch");
    await expect(
      kernel.enqueue({
        title: "Thứ ngoài 0–6",
        kind: "mock",
        commandLine: "date",
        weeklyDay: 7,
        weeklyAt: "09:00",
      }),
    ).rejects.toThrow("Thứ trong tuần không hợp lệ");
    await expect(
      kernel.enqueue({
        title: "Ngày 0",
        kind: "mock",
        commandLine: "date",
        monthlyDay: 0,
        monthlyAt: "09:00",
      }),
    ).rejects.toThrow("Ngày trong tháng không hợp lệ");
    await expect(
      kernel.enqueue({
        title: "Ngày 32",
        kind: "mock",
        commandLine: "date",
        monthlyDay: 32,
        monthlyAt: "09:00",
      }),
    ).rejects.toThrow("Ngày trong tháng không hợp lệ");
    await expect(
      kernel.enqueue({
        title: "Giờ tuần sai dạng",
        kind: "mock",
        commandLine: "date",
        weeklyDay: 1,
        weeklyAt: "9:00",
      }),
    ).rejects.toThrow("Giờ tường hằng tuần không hợp lệ");
    await expect(
      kernel.enqueue({
        title: "Thiếu giờ của lịch tuần",
        kind: "mock",
        commandLine: "date",
        weeklyDay: 1,
      }),
    ).rejects.toThrow("cần đủ cả thứ");
    expect(await kernel.listJobs()).toHaveLength(0);
  });

  it("STOP thắng tuyệt đối cả với việc giờ tường đã quá mốc hẹn", async () => {
    const clock = new MutableClock("2026-11-28T08:00:00.000Z");
    const { kernel, journal, stop } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
      "UTC",
    );
    await kernel.enqueue({
      title: "Hẹn 8:30",
      kind: "mock",
      commandLine: "date",
      runAt: "2026-11-28T08:30:00.000Z",
    });
    clock.advanceMs(3_600_000);
    stop.stopped = true;
    const s = await kernel.runHeartbeat(1);
    expect(s[0]?.halted).toBe(true);
    expect(s[0]?.ran).toBe(0);
    expect((await kernel.listJobs())[0]?.status).toBe("queued");
    expect(
      journal.entries.filter((e) => e.event === "job.started"),
    ).toHaveLength(0);
  });

  it("kết hợp được với --after: việc hẹn giờ tường vẫn chờ phụ thuộc done mới chạy, dù đã tới mốc", async () => {
    const clock = new MutableClock("2026-11-28T08:00:00.000Z");
    const { kernel } = makeKernel(
      defaultPolicyConfig,
      undefined,
      noSleep,
      clock,
      "UTC",
    );
    const parent = await kernel.enqueue({
      title: "Việc cha",
      kind: "mock",
      commandLine: "date",
    });
    const child = await kernel.enqueue({
      title: "Việc con hẹn 08:30",
      kind: "mock",
      commandLine: "date",
      runAt: "2026-11-28T08:30:00.000Z",
      dependsOn: [parent.id],
    });
    expect(child.dependsOn).toEqual([parent.id]);

    // Chu kỳ 1: cha chạy done; con chưa tới mốc nên vẫn chờ.
    const s1 = await kernel.runHeartbeat(1);
    expect(s1[0]?.ran).toBe(1);
    expect(
      (await kernel.listJobs()).find((j) => j.id === child.id)?.status,
    ).toBe("queued");

    // Tới mốc: con chạy, cả hai done.
    clock.advanceMs(30 * 60_000);
    const s2 = await kernel.runHeartbeat(1);
    expect(s2[0]?.ran).toBe(1);
    const statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["done", "done"]);
  });
});

/**
 * Worker giả bị "giết vì quá trần": luôn trả thất bại kèm dấu timedOut —
 * đóng vai đúng kết quả mà worker shell/agent thật trả khi việc chạy quá
 * trần thời gian hiệu lực của nó.
 */
class TimeoutWorker implements WorkerRunner {
  async run(job: Job): Promise<WorkerResult> {
    return {
      ok: false,
      exitCode: null,
      timedOut: true,
      output: `fake: đã chạy "${job.commandLine}" quá trần và bị giết.`,
    };
  }
}

describe("Kernel — trần thời gian riêng của việc", () => {
  it("việc bị giết vì quá trần: kết thúc failed nhưng sự kiện nhật ký là job.timeout, không phải job.failed", async () => {
    const { kernel, journal } = makeKernel(defaultPolicyConfig, {
      shell: new TimeoutWorker(),
      mock: new TimeoutWorker(),
    });
    const job = await kernel.enqueue({
      title: "Việc chạy lâu",
      kind: "mock",
      commandLine: "sleep 5",
      timeoutMs: 1000,
    });
    // Trần riêng được lưu vào hồ sơ việc:
    expect(job.timeoutMs).toBe(1000);

    const summaries = await kernel.runHeartbeat(1);
    expect(summaries[0]?.failed).toBe(1);

    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("failed");

    const events = journal.entries.map((e) => e.event);
    expect(events).toContain("job.timeout");
    expect(events).not.toContain("job.failed");
    const timeoutEntry = journal.entries.find((e) => e.event === "job.timeout");
    expect(timeoutEntry?.jobId).toBe(job.id);
    expect(timeoutEntry?.message).toContain("Quá thời gian cho phép 1 giây");
  });

  it("việc quá trần vẫn được thử lại như failed thường: hết lượt mới dừng hẳn ở failed", async () => {
    const { kernel, journal } = makeKernel(defaultPolicyConfig, {
      shell: new TimeoutWorker(),
      mock: new TimeoutWorker(),
    });
    await kernel.enqueue({
      title: "Việc lâu có thử lại",
      kind: "mock",
      commandLine: "sleep 5",
      timeoutMs: 1000,
      maxRetries: 1,
    });
    // Chu kỳ 1: quá trần → failed → còn lượt nên xếp lại queued.
    await kernel.runHeartbeat(1);
    let jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("queued");
    expect(jobs[0]?.attempts).toBe(1);
    // Chu kỳ 2: quá trần lần nữa → hết lượt → dừng hẳn ở failed.
    await kernel.runHeartbeat(1);
    jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("failed");
    expect(jobs[0]?.attempts).toBe(1);

    const events = journal.entries.map((e) => e.event);
    expect(events.filter((e) => e === "job.timeout")).toHaveLength(2);
    expect(events.filter((e) => e === "job.retry")).toHaveLength(1);
    expect(events).not.toContain("job.failed");
  });

  it("trần thời gian không hợp lệ (0 hoặc âm) bị từ chối ngay khi nạp việc; không đặt thì hồ sơ ghi null", async () => {
    const { kernel } = makeKernel();
    await expect(
      kernel.enqueue({
        title: "Trần bằng 0",
        kind: "mock",
        commandLine: "date",
        timeoutMs: 0,
      }),
    ).rejects.toThrow("Trần thời gian");
    await expect(
      kernel.enqueue({
        title: "Trần âm",
        kind: "mock",
        commandLine: "date",
        timeoutMs: -100,
      }),
    ).rejects.toThrow("Trần thời gian");

    const normal = await kernel.enqueue({
      title: "Việc không đặt trần riêng",
      kind: "mock",
      commandLine: "date",
    });
    expect(normal.timeoutMs).toBeNull();
    const jobs = await kernel.listJobs();
    expect(jobs).toHaveLength(1);
  });
});

/**
 * Worker giả luôn báo mức cách ly qua kết quả — đóng vai worker shell
 * có tầng namespace: mức và câu ghi chú do kịch bản của test quyết.
 */
class IsolationReportingWorker implements WorkerRunner {
  constructor(
    private readonly level: "namespaces" | "none",
    private readonly note: string,
  ) {}
  async run(job: Job): Promise<WorkerResult> {
    return {
      ok: true,
      exitCode: 0,
      output: `iso-fake: đã chạy "${job.commandLine}".`,
      isolation: { level: this.level, note: this.note },
    };
  }
}

describe("Kernel — sự kiện cách ly job.isolation", () => {
  it("worker báo mạng đã tắt nhờ cách ly: nhật ký có job.isolation kèm mức và ghi chú, việc vẫn done", async () => {
    const worker = new IsolationReportingWorker(
      "namespaces",
      "cách ly: mạng tắt + mount riêng (user namespace qua unshare)",
    );
    const { kernel, journal } = makeKernel(defaultPolicyConfig, {
      shell: worker,
      mock: worker,
    });
    const job = await kernel.enqueue({
      title: "Việc trong namespace",
      kind: "mock",
      commandLine: "date",
    });
    const summaries = await kernel.runHeartbeat(1);
    expect(summaries[0]?.ran).toBe(1);
    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("done");

    const isoEntries = journal.entries.filter(
      (e) => e.event === "job.isolation",
    );
    expect(isoEntries).toHaveLength(1);
    expect(isoEntries[0]?.jobId).toBe(job.id);
    expect(isoEntries[0]?.message).toContain("mạng tắt + mount riêng");
  });

  it("worker báo cách ly KHÔNG khả dụng: vẫn ghi job.isolation nói rõ chỉ có cổng môi trường", async () => {
    const worker = new IsolationReportingWorker(
      "none",
      "cách ly: không khả dụng trên máy này (unshare/user namespace không dùng được), chỉ cổng môi trường",
    );
    const { kernel, journal } = makeKernel(defaultPolicyConfig, {
      shell: worker,
      mock: worker,
    });
    await kernel.enqueue({
      title: "Việc không cách ly được",
      kind: "mock",
      commandLine: "date",
    });
    await kernel.runHeartbeat(1);
    const isoEntries = journal.entries.filter(
      (e) => e.event === "job.isolation",
    );
    expect(isoEntries).toHaveLength(1);
    expect(isoEntries[0]?.message).toContain("không khả dụng trên máy này");
    expect(isoEntries[0]?.message).toContain("chỉ cổng môi trường");
  });

  it("worker không có tầng cách ly (không trả trường isolation): nhật ký KHÔNG có job.isolation", async () => {
    const { kernel, journal } = makeKernel();
    await kernel.enqueue({ title: "Việc thường", kind: "mock", commandLine: "date" });
    await kernel.runHeartbeat(1);
    expect(journal.entries.map((e) => e.event)).not.toContain("job.isolation");
  });

  it("việc loại AGENT: worker agent báo mức cách ly thì nhật ký cũng có job.isolation cho đúng việc đó", async () => {
    const worker = new IsolationReportingWorker(
      "namespaces",
      "cách ly: mạng tắt + mount riêng (user namespace qua unshare)",
    );
    const { kernel, journal } = makeKernel(defaultPolicyConfig, {
      agent: worker,
      mock: worker,
    });
    const job = await kernel.enqueue({
      title: "Việc agent trong namespace",
      kind: "agent",
      commandLine: "prompt bất kỳ",
    });
    const summaries = await kernel.runHeartbeat(1);
    expect(summaries[0]?.ran).toBe(1);
    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("done");

    const isoEntries = journal.entries.filter(
      (e) => e.event === "job.isolation",
    );
    expect(isoEntries).toHaveLength(1);
    expect(isoEntries[0]?.jobId).toBe(job.id);
    expect(isoEntries[0]?.message).toContain("mạng tắt + mount riêng");
  });
});

/**
 * Worker giả CÓ đo sổ công sức: trả kèm metrics + signal như worker
 * shell/agent thật sau cải tiến sổ công sức — nhân phải chép nguyên
 * số đo của worker vào sự kiện kết thúc trong nhật ký.
 */
class MetricsWorker implements WorkerRunner {
  async run(job: Job): Promise<WorkerResult> {
    if (job.commandLine.includes("mock-fail")) {
      return {
        ok: false,
        exitCode: 3,
        signal: null,
        output: "metrics-fake: thất bại có số đo.",
        metrics: { durationMs: 250, cpuMs: 40, peakMemoryBytes: 2_000_000 },
      };
    }
    if (job.commandLine.includes("mock-timeout")) {
      return {
        ok: false,
        exitCode: null,
        signal: "SIGTERM",
        timedOut: true,
        output: "metrics-fake: quá trần có số đo.",
        metrics: { durationMs: 1000, cpuMs: 900, peakMemoryBytes: 3_000_000 },
      };
    }
    return {
      ok: true,
      exitCode: 0,
      signal: null,
      output: "metrics-fake: xong có số đo.",
      metrics: { durationMs: 120, cpuMs: 30, peakMemoryBytes: 1_000_000 },
    };
  }
}

describe("Kernel — sổ công sức (metrics) trên sự kiện kết thúc", () => {
  it("việc done: sự kiện job.done mang đúng số đo worker đã trả", async () => {
    const { kernel, journal } = makeKernel(defaultPolicyConfig, {
      shell: new MetricsWorker(),
      mock: new MetricsWorker(),
    });
    const job = await kernel.enqueue({
      title: "Việc có số đo",
      kind: "mock",
      commandLine: "echo đo",
    });
    await kernel.runHeartbeat(1);
    const done = journal.entries.find((e) => e.event === "job.done");
    expect(done?.jobId).toBe(job.id);
    expect(done?.metrics).toEqual({
      durationMs: 120,
      exitCode: 0,
      signal: null,
      cpuMs: 30,
      peakMemoryBytes: 1_000_000,
      // Thống kê byte của bộ lọc đầu ra (cải tiến 24, bật mặc định):
      // đầu ra giả ngắn, không nén được nên hai số bằng nhau.
      outputBytes: 32,
      filteredOutputBytes: 32,
    });
    // Các sự kiện khác (không kết thúc lần chạy) không mang sổ:
    const started = journal.entries.find((e) => e.event === "job.started");
    expect(started?.metrics).toBeUndefined();
  });

  it("việc failed: sự kiện job.failed mang số đo kèm mã thoát của lần chạy", async () => {
    const { kernel, journal } = makeKernel(defaultPolicyConfig, {
      shell: new MetricsWorker(),
      mock: new MetricsWorker(),
    });
    await kernel.enqueue({
      title: "Việc lỗi có số đo",
      kind: "mock",
      commandLine: "mock-fail",
    });
    await kernel.runHeartbeat(1);
    const failed = journal.entries.find((e) => e.event === "job.failed");
    expect(failed?.metrics).toEqual({
      durationMs: 250,
      exitCode: 3,
      signal: null,
      cpuMs: 40,
      peakMemoryBytes: 2_000_000,
      outputBytes: 40,
      filteredOutputBytes: 40,
    });
  });

  it("việc timeout: sự kiện job.timeout mang thời lượng thực tới lúc bị giết + tín hiệu", async () => {
    const { kernel, journal } = makeKernel(defaultPolicyConfig, {
      shell: new MetricsWorker(),
      mock: new MetricsWorker(),
    });
    await kernel.enqueue({
      title: "Việc quá trần có số đo",
      kind: "mock",
      commandLine: "mock-timeout",
      timeoutMs: 1000,
    });
    await kernel.runHeartbeat(1);
    const timeout = journal.entries.find((e) => e.event === "job.timeout");
    expect(timeout?.metrics).toEqual({
      durationMs: 1000,
      exitCode: null,
      signal: "SIGTERM",
      cpuMs: 900,
      peakMemoryBytes: 3_000_000,
      outputBytes: 39,
      filteredOutputBytes: 39,
    });
  });

  it("worker KHÔNG đo (worker giả thường): thời lượng lùi về đồng hồ OS, CPU/bộ nhớ để null", async () => {
    const clock = new MutableClock("2026-11-28T00:00:00.000Z");
    // Worker cho thời gian trôi 700ms trong lúc chạy — đồng hồ OS là
    // nguồn duy nhất nhân có khi worker không trả metrics.
    class ClockAdvancingWorker implements WorkerRunner {
      async run(): Promise<WorkerResult> {
        clock.advanceMs(700);
        return { ok: true, exitCode: 0, output: "đã chạy." };
      }
    }
    const { kernel, journal } = makeKernel(
      defaultPolicyConfig,
      { shell: new ClockAdvancingWorker(), mock: new ClockAdvancingWorker() },
      noSleep,
      clock,
    );
    await kernel.enqueue({
      title: "Việc không số đo",
      kind: "mock",
      commandLine: "echo x",
    });
    await kernel.runHeartbeat(1);
    const done = journal.entries.find((e) => e.event === "job.done");
    expect(done?.metrics).toEqual({
      durationMs: 700,
      exitCode: 0,
      signal: null,
      cpuMs: null,
      peakMemoryBytes: null,
      outputBytes: 12,
      filteredOutputBytes: 12,
    });
  });
});

describe("Kernel — KHOÁ thư mục dữ liệu qua cổng DataLock (cải tiến 20)", () => {
  /** Khoá giả ghi lại số lần được dùng, luôn cho qua. */
  class RecordingLock implements DataLock {
    calls = 0;
    async withLock<T>(fn: () => Promise<T>): Promise<T> {
      this.calls += 1;
      return fn();
    }
  }

  /** Khoá giả luôn từ chối như khi một tiến trình khác đang giữ khoá thật. */
  class RefusingLock implements DataLock {
    async withLock<T>(): Promise<T> {
      throw new Error(
        "Thư mục dữ liệu đang bị KHOÁ bởi tiến trình ai-os PID 4242, giữ khoá từ 2026-11-28T00:00:00.000Z",
      );
    }
  }

  function makeKernelWithLock(lock: DataLock) {
    const store = new MemStore();
    const journal = new MemJournal();
    const stop = new MemStop();
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const kernel = new Kernel({
      store,
      journal,
      stopSignal: stop,
      workers: { shell: new FakeWorker(), mock: new FakeWorker() },
      clock: fixedClock,
      idGen,
      sleeper: noSleep,
      config: defaultPolicyConfig,
      dataLock: lock,
    });
    return { kernel, journal };
  }

  it("mọi thao tác sửa trạng thái đều đi QUA khoá: enqueue, runCycle, cancelJob, requeueJob", async () => {
    const lock = new RecordingLock();
    const { kernel } = makeKernelWithLock(lock);
    const job = await kernel.enqueue({
      title: "Xem giờ",
      kind: "mock",
      commandLine: "date",
    });
    await kernel.runHeartbeat(1);
    expect((await kernel.listJobs())[0]?.status).toBe("done");
    expect(lock.calls).toBeGreaterThanOrEqual(2);
    // Huỷ + chạy lại cũng qua khoá.
    const job2 = await kernel.enqueue({
      title: "Việc hai",
      kind: "mock",
      commandLine: "date",
    });
    const before = lock.calls;
    await kernel.cancelJob(job2.id);
    expect(lock.calls).toBe(before + 1);
    expect(job.id).not.toBe(job2.id);
  });

  it("khoá từ chối (tiến trình khác đang giữ): enqueue và runCycle ném NGUYÊN lỗi rõ ràng, không việc nào chạy, không ghi trạng thái", async () => {
    const lock = new RefusingLock();
    const { kernel, journal } = makeKernelWithLock(lock);
    await expect(
      kernel.enqueue({ title: "Xem giờ", kind: "mock", commandLine: "date" }),
    ).rejects.toThrow("đang bị KHOÁ bởi tiến trình ai-os PID 4242");
    await expect(kernel.runCycle(1)).rejects.toThrow("đang bị KHOÁ");
    expect(journal.entries).toHaveLength(0);
    await expect(kernel.listJobs()).resolves.toEqual([]);
  });
});

describe("Kernel — sự kiện job.agent (cải tiến 22)", () => {
  it("worker agent báo agentCommand → nhật ký có sự kiện job.agent với đúng mô tả lệnh", async () => {
    class AgentDescribingWorker implements WorkerRunner {
      async run(): Promise<WorkerResult> {
        return {
          ok: true,
          exitCode: 0,
          output: "agent đã trả lời",
          agentCommand: "my-agent run --model gpt-x (đã thay prompt)",
        };
      }
    }
    const { kernel, journal } = makeKernel(defaultPolicyConfig, {
      agent: new AgentDescribingWorker(),
    });
    await kernel.enqueue({
      title: "Hỏi agent",
      kind: "agent",
      commandLine: "Tóm tắt tài liệu này",
    });
    const summaries = await kernel.runHeartbeat(1);
    expect(summaries[0]?.ran).toBe(1);
    const agentEvents = journal.entries.filter((e) => e.event === "job.agent");
    expect(agentEvents).toHaveLength(1);
    expect(agentEvents[0]?.jobId).toBe("job-1");
    expect(agentEvents[0]?.message).toContain(
      "my-agent run --model gpt-x (đã thay prompt)",
    );
    expect(agentEvents[0]?.message).toContain("chủ cấu hình");
  });

  it("worker không báo agentCommand (việc shell/mock) → không có sự kiện job.agent", async () => {
    const { kernel, journal } = makeKernel();
    await kernel.enqueue({ title: "Xem giờ", kind: "mock", commandLine: "date" });
    await kernel.runHeartbeat(1);
    expect(journal.entries.map((e) => e.event)).not.toContain("job.agent");
  });
});

describe("Kernel — bộ lọc đầu ra cho agent (cải tiến 24)", () => {
  // Đầu ra `git log` GIẢ (repo demo-app, hash bịa) đủ dài để bộ lọc
  // git-log nén được rõ rệt.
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

  it("bật lọc (mặc định): output giữ bản thô, agentOutput là bản đã lọc, sổ ghi byte trước/sau", async () => {
    const { kernel, journal } = makeKernel(defaultPolicyConfig, {
      shell: new GitLogWorker(),
    });
    await kernel.enqueue({
      title: "Xem lịch sử demo",
      kind: "shell",
      commandLine: "git log",
    });
    await kernel.runHeartbeat(1);

    const jobs = await kernel.listJobs();
    const job = jobs[0];
    expect(job?.status).toBe("done");
    // Bản thô giữ nguyên như trước: còn đủ Author/Date/thân commit.
    expect(job?.output).toContain("Author: Demo Dev");
    expect(job?.output).toContain("Body text that an agent does not need");
    // Bản cho agent: một dòng mỗi commit, không còn phần thừa.
    expect(job?.agentOutput).toContain("demo commit number 1");
    expect(job?.agentOutput).not.toContain("Author:");
    expect(job?.agentOutput).not.toContain("Body text");
    expect((job?.agentOutput ?? "").length).toBeLessThan(
      (job?.output ?? "").length,
    );

    const done = journal.entries.find((e) => e.event === "job.done");
    const rawBytes = new TextEncoder().encode(GIT_LOG_OUTPUT).length;
    expect(done?.metrics?.outputBytes).toBe(rawBytes);
    expect(done?.metrics?.filteredOutputBytes).toBeLessThan(rawBytes);
    expect(done?.metrics?.filteredOutputBytes).toBe(
      new TextEncoder().encode(job?.agentOutput ?? "").length,
    );
  });

  it("tắt lọc (outputFilter: false): agentOutput bằng nguyên output, sổ không có thống kê byte", async () => {
    const { kernel, journal } = makeKernel(
      { ...defaultPolicyConfig, outputFilter: false },
      { shell: new GitLogWorker() },
    );
    await kernel.enqueue({
      title: "Xem lịch sử demo",
      kind: "shell",
      commandLine: "git log",
    });
    await kernel.runHeartbeat(1);

    const jobs = await kernel.listJobs();
    expect(jobs[0]?.agentOutput).toBe(jobs[0]?.output);
    expect(jobs[0]?.output).toContain("Author: Demo Dev");

    const done = journal.entries.find((e) => e.event === "job.done");
    expect(done?.metrics?.outputBytes).toBeUndefined();
    expect(done?.metrics?.filteredOutputBytes).toBeUndefined();
  });

  it("đầu ra không nén được: agentOutput bằng bản thô (fail-open), thống kê byte hai bên bằng nhau", async () => {
    const { kernel, journal } = makeKernel();
    await kernel.enqueue({ title: "Xem giờ", kind: "mock", commandLine: "date" });
    await kernel.runHeartbeat(1);

    const jobs = await kernel.listJobs();
    expect(jobs[0]?.agentOutput).toBe(jobs[0]?.output);
    const done = journal.entries.find((e) => e.event === "job.done");
    expect(done?.metrics?.outputBytes).toBeGreaterThan(0);
    expect(done?.metrics?.filteredOutputBytes).toBe(done?.metrics?.outputBytes);
  });
});

describe("Kernel — tiêm đầu ra phụ thuộc vào prompt agent (cải tiến 25)", () => {
  // Đầu ra `git log` GIẢ như ở describe cải tiến 24 (repo demo-app,
  // hash + email bịa): bộ lọc git-log nén còn một dòng mỗi commit.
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

  it("việc agent có phụ thuộc: prompt nhận được mang bản ĐÃ LỌC của việc phụ thuộc + sự kiện job.context + sổ injectedContextBytes", async () => {
    const agentWorker = new PromptRecordingWorker();
    const { kernel, journal } = makeKernel(defaultPolicyConfig, {
      shell: new GitLogWorker(),
      agent: agentWorker,
    });
    const dep = await kernel.enqueue({
      title: "Xem lịch sử demo",
      kind: "shell",
      commandLine: "git log",
    });
    const agentJob = await kernel.enqueue({
      title: "Tóm tắt lịch sử",
      kind: "agent",
      commandLine: "Tóm tắt các commit gần đây của repo demo-app",
      dependsOn: [dep.id],
    });
    // Chu kỳ 1 chạy việc phụ thuộc (việc agent chưa "ready" ở thời
    // điểm lập kế hoạch), chu kỳ 2 mới chạy việc agent.
    await kernel.runHeartbeat(2);

    const jobs = await kernel.listJobs();
    const depAfter = jobs.find((j) => j.id === dep.id);
    const agentAfter = jobs.find((j) => j.id === agentJob.id);
    expect(agentAfter?.status).toBe("done");

    // Prompt worker nhận được: bắt đầu bằng prompt gốc, kèm ngữ cảnh
    // là bản ĐÃ LỌC (một dòng mỗi commit) — KHÔNG chứa phần thừa của
    // bản thô (Author/thân commit).
    expect(agentWorker.receivedPrompts).toHaveLength(1);
    const received = agentWorker.receivedPrompts[0] ?? "";
    expect(received.startsWith("Tóm tắt các commit gần đây")).toBe(true);
    expect(received).toContain("demo commit number 1");
    expect(received).not.toContain("Author:");
    expect(received).not.toContain("Body text");

    // Hồ sơ việc agent vẫn giữ PROMPT GỐC — bản tiêm chỉ sống trong
    // lần chạy, không ghi đè hồ sơ.
    expect(agentAfter?.commandLine).toBe(
      "Tóm tắt các commit gần đây của repo demo-app",
    );

    // Số byte đã tiêm = đúng số byte của bản đã lọc của việc phụ
    // thuộc (một phụ thuộc duy nhất, dưới mọi trần).
    const expectedBytes = new TextEncoder().encode(
      depAfter?.agentOutput ?? "",
    ).length;
    expect(expectedBytes).toBeGreaterThan(0);
    expect(expectedBytes).toBeLessThan(
      new TextEncoder().encode(GIT_LOG_OUTPUT).length,
    );

    const contextEvents = journal.entries.filter(
      (e) => e.event === "job.context",
    );
    expect(contextEvents).toHaveLength(1);
    expect(contextEvents[0]?.jobId).toBe(agentJob.id);
    expect(contextEvents[0]?.message).toContain(`${expectedBytes} byte`);

    const done = journal.entries.find(
      (e) => e.event === "job.done" && e.jobId === agentJob.id,
    );
    expect(done?.metrics?.injectedContextBytes).toBe(expectedBytes);
    // Sự kiện kết thúc của việc PHỤ THUỘC không mang số byte tiêm:
    const depDone = journal.entries.find(
      (e) => e.event === "job.done" && e.jobId === dep.id,
    );
    expect(depDone?.metrics?.injectedContextBytes).toBeUndefined();
  });

  it("việc agent KHÔNG phụ thuộc: prompt nguyên văn, không sự kiện job.context, sổ không có injectedContextBytes", async () => {
    const agentWorker = new PromptRecordingWorker();
    const { kernel, journal } = makeKernel(defaultPolicyConfig, {
      agent: agentWorker,
    });
    await kernel.enqueue({
      title: "Hỏi agent",
      kind: "agent",
      commandLine: "Trả lời câu hỏi độc lập này",
    });
    await kernel.runHeartbeat(1);
    expect(agentWorker.receivedPrompts).toEqual([
      "Trả lời câu hỏi độc lập này",
    ]);
    expect(journal.entries.map((e) => e.event)).not.toContain("job.context");
    const done = journal.entries.find((e) => e.event === "job.done");
    expect(done?.metrics?.injectedContextBytes).toBeUndefined();
  });

  it("việc SHELL có phụ thuộc: không tiêm — worker nhận đúng dòng lệnh gốc", async () => {
    const shellWorker = new PromptRecordingWorker();
    const { kernel, journal } = makeKernel(defaultPolicyConfig, {
      shell: shellWorker,
    });
    const dep = await kernel.enqueue({
      title: "Việc trước",
      kind: "shell",
      commandLine: "echo trước",
    });
    await kernel.enqueue({
      title: "Việc sau",
      kind: "shell",
      commandLine: "echo sau",
      dependsOn: [dep.id],
    });
    await kernel.runHeartbeat(2);
    expect(shellWorker.receivedPrompts).toEqual(["echo trước", "echo sau"]);
    expect(journal.entries.map((e) => e.event)).not.toContain("job.context");
  });

  it("tắt bộ lọc (outputFilter: false): tiêm bản THÔ của việc phụ thuộc", async () => {
    const agentWorker = new PromptRecordingWorker();
    const { kernel, journal } = makeKernel(
      { ...defaultPolicyConfig, outputFilter: false },
      { shell: new GitLogWorker(), agent: agentWorker },
    );
    const dep = await kernel.enqueue({
      title: "Xem lịch sử demo",
      kind: "shell",
      commandLine: "git log",
    });
    await kernel.enqueue({
      title: "Tóm tắt lịch sử",
      kind: "agent",
      commandLine: "Tóm tắt đi",
      dependsOn: [dep.id],
    });
    await kernel.runHeartbeat(2);
    const received = agentWorker.receivedPrompts[0] ?? "";
    // Không có bản đã lọc → ngữ cảnh là bản thô: còn nguyên Author.
    expect(received).toContain("Author: Demo Dev");
    const contextEvents = journal.entries.filter(
      (e) => e.event === "job.context",
    );
    expect(contextEvents).toHaveLength(1);
  });

  it("đầu ra phụ thuộc dài hơn trần mỗi việc: phần tiêm bị cắt ở trần kèm dòng ghi chú, số byte tiêm đúng trần", async () => {
    // Đầu ra dài ~7.300 ký tự, các dòng KHÁC nhau (bộ lọc generic
    // không gộp được) → agentOutput của việc phụ thuộc là bản thô
    // cắt ở 4.000 ký tự của hồ sơ; phần tiêm phải cắt tiếp ở trần
    // AGENT_CONTEXT_PER_DEPENDENCY_CHARS = 3.000.
    const LONG_OUTPUT = Array.from({ length: 120 }, (_, i) =>
      `dong-so-${String(i).padStart(3, "0")} ${"y".repeat(50)}`,
    ).join("\n");
    class LongWorker implements WorkerRunner {
      async run(): Promise<WorkerResult> {
        return { ok: true, exitCode: 0, output: LONG_OUTPUT };
      }
    }
    const agentWorker = new PromptRecordingWorker();
    const { kernel, journal } = makeKernel(defaultPolicyConfig, {
      shell: new LongWorker(),
      agent: agentWorker,
    });
    const dep = await kernel.enqueue({
      title: "Việc nói nhiều",
      kind: "shell",
      commandLine: "sinh-dau-ra-dai",
    });
    const agentJob = await kernel.enqueue({
      title: "Đọc kết quả",
      kind: "agent",
      commandLine: "Đọc và tóm tắt",
      dependsOn: [dep.id],
    });
    await kernel.runHeartbeat(2);

    const received = agentWorker.receivedPrompts[0] ?? "";
    expect(received).toContain("dong-so-000");
    expect(received).toContain("đã bị cắt bớt cho vừa trần ngữ cảnh");
    // Phần đuôi của đầu ra phụ thuộc (dòng cuối) KHÔNG được tiêm.
    expect(received).not.toContain("dong-so-119");
    const done = journal.entries.find(
      (e) => e.event === "job.done" && e.jobId === agentJob.id,
    );
    // Văn bản toàn ASCII → byte = ký tự; phần tiêm đúng trần 3.000.
    expect(done?.metrics?.injectedContextBytes).toBe(3_000);
  });

  it("việc phụ thuộc không có đầu ra: không tiêm gì, prompt nguyên văn", async () => {
    class EmptyWorker implements WorkerRunner {
      async run(): Promise<WorkerResult> {
        return { ok: true, exitCode: 0, output: "" };
      }
    }
    const agentWorker = new PromptRecordingWorker();
    const { kernel, journal } = makeKernel(defaultPolicyConfig, {
      shell: new EmptyWorker(),
      agent: agentWorker,
    });
    const dep = await kernel.enqueue({
      title: "Việc lặng im",
      kind: "shell",
      commandLine: "true",
    });
    await kernel.enqueue({
      title: "Hỏi tiếp",
      kind: "agent",
      commandLine: "Prompt độc lập",
      dependsOn: [dep.id],
    });
    await kernel.runHeartbeat(2);
    expect(agentWorker.receivedPrompts).toEqual(["Prompt độc lập"]);
    expect(journal.entries.map((e) => e.event)).not.toContain("job.context");
  });
});

/**
 * Bộ chạy KIỂM CHỨNG có kịch bản (cải tiến 27): ghi lại mọi lần được
 * gọi — dòng lệnh của bản sao kiểm chứng, stdin đã nhận, và
 * worktreeSource của bản sao — rồi trả kết quả theo hàm kịch bản
 * (theo số thứ tự lần gọi). Nhờ ghi lại, test khẳng định được nhân
 * truyền ĐẦU RA của việc qua stdin và chạy kiểm chứng bằng bản sao
 * đã gỡ worktree.
 */
class ScriptedVerifyWorker implements WorkerRunner {
  readonly calls: {
    commandLine: string;
    stdinText?: string;
    worktreeSource: string | null;
  }[] = [];
  constructor(
    private readonly script: (call: number) => WorkerResult,
  ) {}
  async run(job: Job, input?: WorkerRunInput): Promise<WorkerResult> {
    this.calls.push({
      commandLine: job.commandLine,
      stdinText: input?.stdinText,
      worktreeSource: job.worktreeSource,
    });
    return this.script(this.calls.length);
  }
}

/** Worker việc đếm số lần chạy — để khẳng định thử lại chạy lại cả việc. */
class CountingWorker implements WorkerRunner {
  runs = 0;
  async run(job: Job): Promise<WorkerResult> {
    this.runs += 1;
    return {
      ok: true,
      exitCode: 0,
      output: `counting: đã chạy "${job.commandLine}" lần ${this.runs}.`,
    };
  }
}

/** Dựng nhân CÓ lắp bộ chạy kiểm chứng (makeKernel cũ không lắp). */
function makeVerifyKernel(verifyWorker?: WorkerRunner, jobWorker?: WorkerRunner) {
  const store = new MemStore();
  const journal = new MemJournal();
  const stop = new MemStop();
  let counter = 0;
  const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
  const worker = jobWorker ?? new FakeWorker();
  const kernel = new Kernel({
    store,
    journal,
    stopSignal: stop,
    workers: { shell: worker, mock: worker },
    ...(verifyWorker !== undefined ? { verifyWorker } : {}),
    clock: fixedClock,
    idGen,
    sleeper: noSleep,
    config: defaultPolicyConfig,
  });
  return { kernel, journal, stop };
}

describe("Kernel — bước kiểm chứng sau khi chạy (cải tiến 27)", () => {
  it("(a) kiểm chứng thoát 0: việc done, verified = true, sự kiện job.verified; lệnh kiểm chứng nhận đầu ra của việc qua stdin", async () => {
    const verifyWorker = new ScriptedVerifyWorker(() => ({
      ok: true,
      exitCode: 0,
      output: "verify-fake: đạt.",
    }));
    const { kernel, journal } = makeVerifyKernel(verifyWorker);
    await kernel.enqueue({
      title: "Tạo báo cáo giả",
      kind: "shell",
      commandLine: "tao bao cao",
      verifyCommand: "grep -q fake",
    });
    const summaries = await kernel.runHeartbeat(1);
    expect(summaries[0]?.ran).toBe(1);
    expect(summaries[0]?.failed).toBe(0);

    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("done");
    expect(jobs[0]?.verified).toBe(true);
    expect(jobs[0]?.verifyCommand).toBe("grep -q fake");

    // Lệnh kiểm chứng chạy đúng một lần, bằng đúng lệnh đã đặt, và
    // nhận ĐẦU RA THÔ của việc qua stdin; bản sao kiểm chứng đã gỡ
    // worktree (ở đây việc vốn không có worktree nên là null).
    expect(verifyWorker.calls).toHaveLength(1);
    expect(verifyWorker.calls[0]?.commandLine).toBe("grep -q fake");
    expect(verifyWorker.calls[0]?.stdinText).toBe(
      `fake: đã chạy "tao bao cao".`,
    );
    expect(verifyWorker.calls[0]?.worktreeSource).toBeNull();

    const events = journal.entries.map((e) => e.event);
    expect(events).toContain("job.verified");
    expect(events).toContain("job.done");
    expect(events).not.toContain("job.verify_failed");
    // Sự kiện kiểm chứng đứng TRƯỚC sự kiện kết thúc lần chạy.
    expect(events.indexOf("job.verified")).toBeLessThan(
      events.indexOf("job.done"),
    );
  });

  it("(b) kiểm chứng thoát 1: việc failed, verified = false, sự kiện job.verify_failed kèm mã thoát — không có job.done", async () => {
    const verifyWorker = new ScriptedVerifyWorker(() => ({
      ok: false,
      exitCode: 1,
      output: "verify-fake: đầu ra thiếu dòng tổng.",
    }));
    const { kernel, journal } = makeVerifyKernel(verifyWorker);
    await kernel.enqueue({
      title: "Việc kiểm chứng trượt",
      kind: "shell",
      commandLine: "tao bao cao",
      verifyCommand: "grep -q tong",
    });
    const summaries = await kernel.runHeartbeat(1);
    expect(summaries[0]?.failed).toBe(1);

    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("failed");
    expect(jobs[0]?.verified).toBe(false);
    // Mã thoát của VIỆC vẫn là 0 (việc chạy thành công) — thất bại
    // đến từ kiểm chứng, phân biệt nằm ở sự kiện riêng + verified.
    expect(jobs[0]?.exitCode).toBe(0);

    const events = journal.entries.map((e) => e.event);
    expect(events).toContain("job.verify_failed");
    expect(events).toContain("job.failed");
    expect(events).not.toContain("job.done");
    const verifyFailed = journal.entries.find(
      (e) => e.event === "job.verify_failed",
    );
    expect(verifyFailed?.message).toContain("mã thoát 1");
    expect(verifyFailed?.message).toContain("grep -q tong");
  });

  it("(b) thử lại chạy lại CẢ việc lẫn lệnh kiểm chứng: trượt lần đầu, đạt lần sau → done", async () => {
    const jobWorker = new CountingWorker();
    const verifyWorker = new ScriptedVerifyWorker((call) =>
      call === 1
        ? { ok: false, exitCode: 1, output: "verify-fake: lần đầu trượt." }
        : { ok: true, exitCode: 0, output: "verify-fake: lần sau đạt." },
    );
    const { kernel, journal } = makeVerifyKernel(verifyWorker, jobWorker);
    await kernel.enqueue({
      title: "Việc thử lại kèm kiểm chứng",
      kind: "shell",
      commandLine: "tao bao cao",
      verifyCommand: "grep -q ok",
      maxRetries: 1,
    });
    await kernel.runHeartbeat(2);

    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("done");
    expect(jobs[0]?.verified).toBe(true);
    expect(jobs[0]?.attempts).toBe(1);
    // Cả việc lẫn lệnh kiểm chứng đều chạy lại ở lần thử thứ hai.
    expect(jobWorker.runs).toBe(2);
    expect(verifyWorker.calls).toHaveLength(2);
    const events = journal.entries.map((e) => e.event);
    expect(events).toContain("job.verify_failed");
    expect(events).toContain("job.retry");
    expect(events).toContain("job.verified");
    expect(events).toContain("job.done");
  });

  it("(e) kiểm chứng quá thời gian (worker báo timedOut): tính là kiểm chứng trượt, việc failed", async () => {
    const verifyWorker = new ScriptedVerifyWorker(() => ({
      ok: false,
      exitCode: null,
      output: "",
      timedOut: true,
    }));
    const { kernel, journal } = makeVerifyKernel(verifyWorker);
    await kernel.enqueue({
      title: "Việc kiểm chứng treo",
      kind: "shell",
      commandLine: "tao bao cao",
      verifyCommand: "sleep 999",
    });
    await kernel.runHeartbeat(1);

    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("failed");
    expect(jobs[0]?.verified).toBe(false);
    const verifyFailed = journal.entries.find(
      (e) => e.event === "job.verify_failed",
    );
    expect(verifyFailed?.message).toContain("quá thời gian cho phép");
    expect(journal.entries.map((e) => e.event)).not.toContain("job.done");
  });

  it("(c) không đặt lệnh kiểm chứng: hành vi y như cũ — không sự kiện kiểm chứng nào, verified = null", async () => {
    const verifyWorker = new ScriptedVerifyWorker(() => ({
      ok: true,
      exitCode: 0,
      output: "verify-fake: không được gọi.",
    }));
    const { kernel, journal } = makeVerifyKernel(verifyWorker);
    await kernel.enqueue({
      title: "Việc thường không kiểm chứng",
      kind: "mock",
      commandLine: "date",
    });
    await kernel.runHeartbeat(1);

    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("done");
    expect(jobs[0]?.verifyCommand).toBeNull();
    expect(jobs[0]?.verified).toBeNull();
    expect(verifyWorker.calls).toHaveLength(0);
    const events = journal.entries.map((e) => e.event);
    expect(events).not.toContain("job.verified");
    expect(events).not.toContain("job.verify_failed");
  });

  it("(c) việc chính thất bại thì không chạy kiểm chứng: verified ở yên null", async () => {
    const verifyWorker = new ScriptedVerifyWorker(() => ({
      ok: true,
      exitCode: 0,
      output: "verify-fake: không được gọi.",
    }));
    const { kernel, journal } = makeVerifyKernel(verifyWorker);
    await kernel.enqueue({
      title: "Việc hỏng trước kiểm chứng",
      kind: "shell",
      commandLine: "mock-fail ngay",
      verifyCommand: "grep -q ok",
    });
    await kernel.runHeartbeat(1);

    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("failed");
    expect(jobs[0]?.verified).toBeNull();
    expect(verifyWorker.calls).toHaveLength(0);
    const events = journal.entries.map((e) => e.event);
    expect(events).not.toContain("job.verified");
    expect(events).not.toContain("job.verify_failed");
  });

  it("(d) lệnh kiểm chứng chứa mẫu cấm: việc bị blocked ở cổng như lệnh chính — không chạy việc, không chạy kiểm chứng", async () => {
    const jobWorker = new CountingWorker();
    const verifyWorker = new ScriptedVerifyWorker(() => ({
      ok: true,
      exitCode: 0,
      output: "verify-fake: không được gọi.",
    }));
    const { kernel, journal } = makeVerifyKernel(verifyWorker, jobWorker);
    await kernel.enqueue({
      title: "Việc có lệnh kiểm chứng nguy hiểm",
      kind: "shell",
      commandLine: "date",
      verifyCommand: "rm -rf /tmp/x",
    });
    const summaries = await kernel.runHeartbeat(1);
    expect(summaries[0]?.blocked).toBe(1);
    expect(summaries[0]?.ran).toBe(0);

    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("blocked");
    expect(jobs[0]?.blockedReason).toContain("Lệnh kiểm chứng");
    expect(jobs[0]?.blockedReason).toContain("rm -rf");
    expect(jobWorker.runs).toBe(0);
    expect(verifyWorker.calls).toHaveLength(0);
    expect(journal.entries.map((e) => e.event)).toContain("job.blocked");
  });

  it("chưa lắp bộ chạy kiểm chứng mà việc có lệnh kiểm chứng: kiểm chứng tính là trượt, việc failed kèm lý do rõ", async () => {
    const { kernel, journal } = makeVerifyKernel(undefined);
    await kernel.enqueue({
      title: "Việc cần kiểm chứng nhưng thiếu bộ chạy",
      kind: "shell",
      commandLine: "tao bao cao",
      verifyCommand: "grep -q ok",
    });
    await kernel.runHeartbeat(1);

    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("failed");
    expect(jobs[0]?.verified).toBe(false);
    const verifyFailed = journal.entries.find(
      (e) => e.event === "job.verify_failed",
    );
    expect(verifyFailed?.message).toContain("Chưa lắp bộ chạy kiểm chứng");
  });

  it("chuẩn hoá lệnh kiểm chứng: toàn khoảng trắng = không có lệnh kiểm chứng; hai đầu thừa khoảng trắng bị cắt", async () => {
    const verifyWorker = new ScriptedVerifyWorker(() => ({
      ok: true,
      exitCode: 0,
      output: "verify-fake: đạt.",
    }));
    const { kernel } = makeVerifyKernel(verifyWorker);
    const blank = await kernel.enqueue({
      title: "Lệnh kiểm chứng rỗng",
      kind: "shell",
      commandLine: "date",
      verifyCommand: "   ",
    });
    expect(blank.verifyCommand).toBeNull();
    const padded = await kernel.enqueue({
      title: "Lệnh kiểm chứng thừa khoảng trắng",
      kind: "shell",
      commandLine: "date",
      verifyCommand: "  grep -q ok  ",
    });
    expect(padded.verifyCommand).toBe("grep -q ok");
    await kernel.runHeartbeat(2);
    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("done");
    expect(jobs[0]?.verified).toBeNull();
    expect(jobs[1]?.status).toBe("done");
    expect(jobs[1]?.verified).toBe(true);
  });
});

describe("Kernel — thời lượng kiểm chứng vào sổ công sức (cải tiến 34)", () => {
  /** Worker việc TỰ ĐO thời lượng (như worker thật): trả metrics cố định. */
  class MeasuredJobWorker implements WorkerRunner {
    async run(): Promise<WorkerResult> {
      return {
        ok: true,
        exitCode: 0,
        output: "measured: đã chạy.",
        metrics: { durationMs: 1000, cpuMs: 100, peakMemoryBytes: 2048 },
      };
    }
  }

  it("(a) kiểm chứng đạt, bộ chạy kiểm chứng tự đo: sổ của job.done mang verifyDurationMs của worker, durationMs của lần chạy chính KHÔNG đổi", async () => {
    const verifyWorker = new ScriptedVerifyWorker(() => ({
      ok: true,
      exitCode: 0,
      output: "verify-fake: đạt.",
      metrics: { durationMs: 250, cpuMs: null, peakMemoryBytes: null },
    }));
    const { kernel, journal } = makeVerifyKernel(
      verifyWorker,
      new MeasuredJobWorker(),
    );
    await kernel.enqueue({
      title: "Việc đo thời lượng kiểm chứng",
      kind: "shell",
      commandLine: "tao bao cao",
      verifyCommand: "grep -q ok",
    });
    await kernel.runHeartbeat(1);

    const done = journal.entries.find((e) => e.event === "job.done");
    expect(done?.metrics?.verifyDurationMs).toBe(250);
    // Thời lượng chính vẫn là số đo của lần chạy VIỆC (1.000ms do
    // worker việc tự đo) — KHÔNG gộp 250ms của bước kiểm chứng.
    expect(done?.metrics?.durationMs).toBe(1000);
    expect(done?.metrics?.cpuMs).toBe(100);
  });

  it("(a) bộ chạy kiểm chứng KHÔNG tự đo: verifyDurationMs lùi về hiệu mốc đồng hồ OS quanh lời gọi kiểm chứng", async () => {
    // Đồng hồ TIẾN 30ms mỗi lần đọc: hai mốc quanh lời gọi kiểm
    // chứng (ghi cho span con) cách nhau đúng một bước tiến vì
    // worker giả không đọc đồng hồ — hiệu đó là số lùi về.
    let tick = 0;
    const baseMs = Date.parse("2026-11-30T00:00:00.000Z");
    const tickingClock: Clock = {
      nowIso: () =>
        new Date(baseMs + (tick += 30)).toISOString(),
    };
    const store = new MemStore();
    const journal = new MemJournal();
    const stop = new MemStop();
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const worker = new FakeWorker();
    const verifyWorker = new ScriptedVerifyWorker(() => ({
      ok: true,
      exitCode: 0,
      output: "verify-fake: đạt, không số đo.",
    }));
    const kernel = new Kernel({
      store,
      journal,
      stopSignal: stop,
      workers: { shell: worker, mock: worker },
      verifyWorker,
      clock: tickingClock,
      idGen,
      sleeper: noSleep,
      config: defaultPolicyConfig,
    });
    await kernel.enqueue({
      title: "Việc kiểm chứng không số đo",
      kind: "shell",
      commandLine: "tao bao cao",
      verifyCommand: "grep -q ok",
    });
    await kernel.runHeartbeat(1);

    const done = journal.entries.find((e) => e.event === "job.done");
    expect(done?.metrics?.verifyDurationMs).toBe(30);
  });

  it("(b) kiểm chứng TRƯỢT: sổ của job.failed cũng mang verifyDurationMs (bước có chạy thì có số)", async () => {
    const verifyWorker = new ScriptedVerifyWorker(() => ({
      ok: false,
      exitCode: 1,
      output: "verify-fake: trượt.",
      metrics: { durationMs: 90, cpuMs: null, peakMemoryBytes: null },
    }));
    const { kernel, journal } = makeVerifyKernel(verifyWorker);
    await kernel.enqueue({
      title: "Việc kiểm chứng trượt có số đo",
      kind: "shell",
      commandLine: "tao bao cao",
      verifyCommand: "grep -q tong",
    });
    await kernel.runHeartbeat(1);

    expect(
      journal.entries.some((e) => e.event === "job.done"),
    ).toBe(false);
    const failed = journal.entries.find((e) => e.event === "job.failed");
    expect(failed?.metrics?.verifyDurationMs).toBe(90);
  });

  it("(c) không đặt lệnh kiểm chứng: sổ của sự kiện kết thúc KHÔNG có trường verifyDurationMs", async () => {
    const verifyWorker = new ScriptedVerifyWorker(() => ({
      ok: true,
      exitCode: 0,
      output: "verify-fake: không được gọi.",
    }));
    const { kernel, journal } = makeVerifyKernel(verifyWorker);
    await kernel.enqueue({
      title: "Việc thường, không kiểm chứng",
      kind: "shell",
      commandLine: "tao bao cao",
    });
    await kernel.runHeartbeat(1);

    const done = journal.entries.find((e) => e.event === "job.done");
    expect(done?.metrics).toBeDefined();
    expect(done?.metrics).not.toHaveProperty("verifyDurationMs");
  });

  it("(c) việc chính HỎNG trước kiểm chứng (dù có đặt lệnh): bước không chạy, sổ của job.failed không có verifyDurationMs", async () => {
    const verifyWorker = new ScriptedVerifyWorker(() => ({
      ok: true,
      exitCode: 0,
      output: "verify-fake: không được gọi.",
    }));
    const { kernel, journal } = makeVerifyKernel(verifyWorker);
    await kernel.enqueue({
      title: "Việc hỏng trước kiểm chứng",
      kind: "shell",
      commandLine: "mock-fail ngay",
      verifyCommand: "grep -q ok",
    });
    await kernel.runHeartbeat(1);

    expect(verifyWorker.calls).toHaveLength(0);
    const failed = journal.entries.find((e) => e.event === "job.failed");
    expect(failed?.metrics).toBeDefined();
    expect(failed?.metrics).not.toHaveProperty("verifyDurationMs");
  });
});

describe("Kernel — bộ nhớ dài hạn cho việc agent (cải tiến 28)", () => {
  /** Kho nhớ giả trong bộ nhớ — cài ngay trong test như các kho giả khác. */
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

  /** Worker agent giả: ghi lại prompt đã nhận, trả đầu ra cố định do test đặt. */
  class FixedOutputAgentWorker implements WorkerRunner {
    readonly receivedPrompts: string[] = [];
    constructor(private readonly output: string) {}
    async run(job: Job): Promise<WorkerResult> {
      this.receivedPrompts.push(job.commandLine);
      return { ok: true, exitCode: 0, output: this.output };
    }
  }

  function makeMemoryKernel(
    config: PolicyConfig,
    workers: Partial<Record<JobKind, WorkerRunner>>,
    memoryStore?: MemMemoryStore,
  ) {
    const store = new MemStore();
    const journal = new MemJournal();
    const stop = new MemStop();
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const kernel = new Kernel({
      store,
      journal,
      stopSignal: stop,
      workers,
      clock: fixedClock,
      idGen,
      sleeper: noSleep,
      config,
      ...(memoryStore ? { memoryStore } : {}),
    });
    return { kernel, journal };
  }

  const memoryOn: PolicyConfig = { ...defaultPolicyConfig, agentMemory: true };

  it("(a) tiêm đúng mục liên quan vào prompt agent + sự kiện job.memory.injected + sổ injectedMemoryBytes; hồ sơ giữ prompt gốc", async () => {
    const memoryStore = new MemMemoryStore();
    memoryStore.entries.push(
      {
        topic: "deploy demo-app",
        content: "Deploy demo-app phải chạy kiểm chứng trước khi phát hành.",
        source: "job-cu-1",
        at: "2026-11-29T01:00:00.000Z",
      },
      {
        topic: "thời tiết Okinawa",
        content: "Mùa mưa kéo dài tới giữa tháng bảy, trời rất ẩm.",
        source: "job-cu-2",
        at: "2026-11-29T02:00:00.000Z",
      },
    );
    const agentWorker = new FixedOutputAgentWorker("agent: xong.");
    const { kernel, journal } = makeMemoryKernel(
      memoryOn,
      { agent: agentWorker },
      memoryStore,
    );
    const job = await kernel.enqueue({
      title: "Deploy bản mới",
      kind: "agent",
      commandLine: "Deploy demo-app lên staging giúp tôi",
    });
    await kernel.runHeartbeat(1);

    expect(agentWorker.receivedPrompts).toHaveLength(1);
    const received = agentWorker.receivedPrompts[0] ?? "";
    expect(received.startsWith("Deploy demo-app lên staging giúp tôi")).toBe(
      true,
    );
    expect(received).toContain("phải chạy kiểm chứng trước khi phát hành");
    expect(received).not.toContain("Mùa mưa");

    const after = (await kernel.listJobs()).find((j) => j.id === job.id);
    expect(after?.status).toBe("done");
    expect(after?.commandLine).toBe("Deploy demo-app lên staging giúp tôi");

    const injected = journal.entries.filter(
      (e) => e.event === "job.memory.injected",
    );
    expect(injected).toHaveLength(1);
    expect(injected[0]?.jobId).toBe(job.id);
    const expectedBytes = new TextEncoder().encode(
      "Deploy demo-app phải chạy kiểm chứng trước khi phát hành.",
    ).length;
    expect(injected[0]?.message).toContain(`${expectedBytes} byte`);
    const done = journal.entries.find(
      (e) => e.event === "job.done" && e.jobId === job.id,
    );
    expect(done?.metrics?.injectedMemoryBytes).toBe(expectedBytes);
  });

  it("(c) trích dòng AIOS-MEMORY: từ đầu ra vào kho, nguồn = id việc + thời gian của OS, sự kiện job.memory.written", async () => {
    const memoryStore = new MemMemoryStore();
    const output = [
      "Đã deploy xong bản demo.",
      "AIOS-MEMORY: deploy demo-app | Lần sau nhớ kiểm chứng trước khi phát hành.",
      "AIOS-MEMORY: staging | Staging ở https://staging.example.invalid",
      "Hết báo cáo.",
    ].join("\n");
    const agentWorker = new FixedOutputAgentWorker(output);
    const { kernel, journal } = makeMemoryKernel(
      memoryOn,
      { agent: agentWorker },
      memoryStore,
    );
    const job = await kernel.enqueue({
      title: "Deploy thử",
      kind: "agent",
      commandLine: "Deploy demo-app thử một lần",
    });
    await kernel.runHeartbeat(1);

    expect((await kernel.listJobs())[0]?.status).toBe("done");
    expect(memoryStore.entries).toHaveLength(2);
    expect(memoryStore.entries[0]).toEqual({
      topic: "deploy demo-app",
      content: "Lần sau nhớ kiểm chứng trước khi phát hành.",
      source: job.id,
      at: "2026-11-28T00:00:00.000Z",
    });
    expect(memoryStore.entries[1]?.topic).toBe("staging");
    const written = journal.entries.filter(
      (e) => e.event === "job.memory.written",
    );
    expect(written).toHaveLength(1);
    expect(written[0]?.jobId).toBe(job.id);
    // Đầu ra KHÔNG có dòng đánh dấu thì không có sự kiện ghi nào nữa.
    expect(
      journal.entries.filter((e) => e.event === "job.memory.skipped"),
    ).toHaveLength(0);
  });

  it("(d) quá trần ghi mỗi lần chạy: chỉ ghi 5 mục, sự kiện job.memory.skipped, việc vẫn done", async () => {
    const memoryStore = new MemMemoryStore();
    const output = Array.from(
      { length: 7 },
      (_, i) => `AIOS-MEMORY: chủ đề giả ${i} | nội dung giả số ${i}`,
    ).join("\n");
    const agentWorker = new FixedOutputAgentWorker(output);
    const { kernel, journal } = makeMemoryKernel(
      memoryOn,
      { agent: agentWorker },
      memoryStore,
    );
    await kernel.enqueue({
      title: "Việc nói nhiều",
      kind: "agent",
      commandLine: "Làm việc gì đó dài",
    });
    await kernel.runHeartbeat(1);

    expect((await kernel.listJobs())[0]?.status).toBe("done");
    expect(memoryStore.entries).toHaveLength(5);
    const skipped = journal.entries.filter(
      (e) => e.event === "job.memory.skipped",
    );
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.message).toContain("Bỏ qua 2 đề xuất");
  });

  it("(cải tiến 44) trần ghi đặt qua cấu hình: nâng memoryWriteMaxEntriesPerRun lên 10 → ghi cả 7 mục, không sự kiện bỏ qua", async () => {
    const memoryStore = new MemMemoryStore();
    const output = Array.from(
      { length: 7 },
      (_, i) => `AIOS-MEMORY: chủ đề giả ${i} | nội dung giả số ${i}`,
    ).join("\n");
    const agentWorker = new FixedOutputAgentWorker(output);
    const { kernel, journal } = makeMemoryKernel(
      { ...memoryOn, memoryWriteMaxEntriesPerRun: 10 },
      { agent: agentWorker },
      memoryStore,
    );
    await kernel.enqueue({
      title: "Việc nói nhiều",
      kind: "agent",
      commandLine: "Làm việc gì đó dài",
    });
    await kernel.runHeartbeat(1);

    expect((await kernel.listJobs())[0]?.status).toBe("done");
    expect(memoryStore.entries).toHaveLength(7);
    expect(
      journal.entries.filter((e) => e.event === "job.memory.skipped"),
    ).toEqual([]);
  });

  it("(cải tiến 44) hạ trần qua cấu hình cũng có hiệu lực: trần 2 mục + trần nội dung 10 ký tự → sự kiện bỏ qua nêu đúng số hiệu lực", async () => {
    const memoryStore = new MemMemoryStore();
    const output = [
      "AIOS-MEMORY: một | ngắn",
      "AIOS-MEMORY: hai | ngắn",
      "AIOS-MEMORY: ba | ngắn",
      "AIOS-MEMORY: dài | nội dung này dài hơn mười ký tự",
    ].join("\n");
    const agentWorker = new FixedOutputAgentWorker(output);
    const { kernel, journal } = makeMemoryKernel(
      {
        ...memoryOn,
        memoryWriteMaxEntriesPerRun: 2,
        memoryWriteMaxEntryChars: 10,
      },
      { agent: agentWorker },
      memoryStore,
    );
    await kernel.enqueue({
      title: "Việc bị trần cấu hình chặn",
      kind: "agent",
      commandLine: "Làm việc gì đó",
    });
    await kernel.runHeartbeat(1);

    expect((await kernel.listJobs())[0]?.status).toBe("done");
    expect(memoryStore.entries).toHaveLength(2);
    const skipped = journal.entries.filter(
      (e) => e.event === "job.memory.skipped",
    );
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.message).toContain("quá trần 2 mục mỗi lần chạy");
    expect(skipped[0]?.message).toContain("nội dung dài hơn trần 10 ký tự");
  });

  it("(e) công tắc TẮT (mặc định): không tiêm, không trích, không sự kiện bộ nhớ — hành vi như trước", async () => {
    const memoryStore = new MemMemoryStore();
    memoryStore.entries.push({
      topic: "deploy demo-app",
      content: "Deploy demo-app phải chạy kiểm chứng trước khi phát hành.",
      source: "job-cu-1",
      at: "2026-11-29T01:00:00.000Z",
    });
    const output = "Xong.\nAIOS-MEMORY: deploy | Một đề xuất sẽ bị bỏ qua.";
    const agentWorker = new FixedOutputAgentWorker(output);
    const { kernel, journal } = makeMemoryKernel(
      defaultPolicyConfig,
      { agent: agentWorker },
      memoryStore,
    );
    await kernel.enqueue({
      title: "Deploy bản mới",
      kind: "agent",
      commandLine: "Deploy demo-app lên staging giúp tôi",
    });
    await kernel.runHeartbeat(1);

    expect(agentWorker.receivedPrompts).toEqual([
      "Deploy demo-app lên staging giúp tôi",
    ]);
    expect(memoryStore.entries).toHaveLength(1);
    expect(
      journal.entries.filter((e) => e.event.startsWith("job.memory")),
    ).toHaveLength(0);
    const done = journal.entries.find((e) => e.event === "job.done");
    expect(done?.metrics?.injectedMemoryBytes).toBeUndefined();
  });

  it("(f) việc SHELL: không tiêm, không trích — kể cả khi đầu ra có dòng AIOS-MEMORY:", async () => {
    const memoryStore = new MemMemoryStore();
    const output = "shell xong.\nAIOS-MEMORY: shell | Đề xuất từ việc shell.";
    const shellWorker = new FixedOutputAgentWorker(output);
    const { kernel, journal } = makeMemoryKernel(
      memoryOn,
      { shell: shellWorker },
      memoryStore,
    );
    await kernel.enqueue({
      title: "Việc shell",
      kind: "shell",
      commandLine: "echo deploy demo-app",
    });
    await kernel.runHeartbeat(1);

    expect(shellWorker.receivedPrompts).toEqual(["echo deploy demo-app"]);
    expect(memoryStore.entries).toHaveLength(0);
    expect(
      journal.entries.filter((e) => e.event.startsWith("job.memory")),
    ).toHaveLength(0);
  });

  it("công tắc bật nhưng kho CHƯA được lắp: việc agent chạy bình thường, prompt nguyên văn", async () => {
    const agentWorker = new FixedOutputAgentWorker("agent: xong.");
    const { kernel, journal } = makeMemoryKernel(memoryOn, {
      agent: agentWorker,
    });
    await kernel.enqueue({
      title: "Deploy bản mới",
      kind: "agent",
      commandLine: "Deploy demo-app lên staging giúp tôi",
    });
    await kernel.runHeartbeat(1);
    expect(agentWorker.receivedPrompts).toEqual([
      "Deploy demo-app lên staging giúp tôi",
    ]);
    expect((await kernel.listJobs())[0]?.status).toBe("done");
    expect(
      journal.entries.filter((e) => e.event.startsWith("job.memory")),
    ).toHaveLength(0);
  });

  it("addMemory (đường CLI): ghi nguồn 'cli' + sự kiện memory.added; trùng hệt thì ném lỗi rõ", async () => {
    const memoryStore = new MemMemoryStore();
    const { kernel, journal } = makeMemoryKernel(
      defaultPolicyConfig,
      {},
      memoryStore,
    );
    const entry = await kernel.addMemory(
      "deploy demo-app",
      "Chủ dặn: luôn kiểm chứng trước khi phát hành.",
    );
    expect(entry.source).toBe("cli");
    expect(entry.at).toBe("2026-11-28T00:00:00.000Z");
    expect(memoryStore.entries).toEqual([entry]);
    expect(journal.entries.map((e) => e.event)).toContain("memory.added");
    await expect(
      kernel.addMemory(
        "deploy demo-app",
        "Chủ dặn: luôn kiểm chứng trước khi phát hành.",
      ),
    ).rejects.toThrow("trùng hệt");
    expect(await kernel.searchMemory("KIỂM CHỨNG")).toEqual([entry]);
    expect(await kernel.searchMemory("không-tồn-tại")).toEqual([]);
  });
});

describe("Kernel — xoá mục nhớ theo định danh (cải tiến 32)", () => {
  /** Kho nhớ giả — bản sao tối thiểu của bản trong describe cải tiến 28. */
  class MemMemoryStore32 implements MemoryStore {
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

  /** Worker agent giả: ghi lại prompt đã nhận. */
  class RecordingAgentWorker implements WorkerRunner {
    readonly receivedPrompts: string[] = [];
    async run(job: Job): Promise<WorkerResult> {
      this.receivedPrompts.push(job.commandLine);
      return { ok: true, exitCode: 0, output: "agent: xong." };
    }
  }

  function makeKernel32(
    config: PolicyConfig,
    workers: Partial<Record<JobKind, WorkerRunner>>,
    memoryStore?: MemMemoryStore32,
  ) {
    const store = new MemStore();
    const journal = new MemJournal();
    const stop = new MemStop();
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const kernel = new Kernel({
      store,
      journal,
      stopSignal: stop,
      workers,
      clock: fixedClock,
      idGen,
      sleeper: noSleep,
      config,
      ...(memoryStore ? { memoryStore } : {}),
    });
    return { kernel, journal };
  }

  const entryDeploy: MemoryEntry = {
    topic: "deploy demo-app",
    content: "Deploy demo-app phải chạy kiểm chứng trước khi phát hành.",
    source: "job-cu-1",
    at: "2026-11-29T01:00:00.000Z",
  };
  const entryWeather: MemoryEntry = {
    topic: "thời tiết Okinawa",
    content: "Mùa mưa kéo dài tới giữa tháng bảy, trời rất ẩm.",
    source: "job-cu-2",
    at: "2026-11-29T02:00:00.000Z",
  };

  it("(a)+(c) removeMemory: xoá đúng mục theo id, mục khác nguyên vẹn, sự kiện memory.removed kèm id + chủ đề vào nhật ký", async () => {
    const memoryStore = new MemMemoryStore32();
    memoryStore.entries.push(entryDeploy, entryWeather);
    // Công tắc agentMemory TẮT (config mặc định): đường xoá của chủ vẫn chạy.
    const { kernel, journal } = makeKernel32(
      defaultPolicyConfig,
      {},
      memoryStore,
    );
    const id = memoryEntryId(entryDeploy);
    const removed = await kernel.removeMemory(id);
    expect(removed).toEqual(entryDeploy);
    expect(await kernel.listMemory()).toEqual([entryWeather]);
    expect(memoryStore.entries).toEqual([entryWeather]);

    const events = journal.entries.filter((e) => e.event === "memory.removed");
    expect(events).toHaveLength(1);
    expect(events[0]?.jobId).toBeNull();
    expect(events[0]?.message).toContain(id);
    expect(events[0]?.message).toContain("deploy demo-app");
    expect(events[0]?.message).toContain("phải chạy kiểm chứng");
  });

  it("(d) removeMemory với id không tồn tại → ném lỗi rõ ràng, kho không đổi, không có sự kiện memory.removed", async () => {
    const memoryStore = new MemMemoryStore32();
    memoryStore.entries.push(entryDeploy);
    const { kernel, journal } = makeKernel32(
      defaultPolicyConfig,
      {},
      memoryStore,
    );
    await expect(kernel.removeMemory("0000000000000000")).rejects.toThrow(
      "không có mục nào mang id",
    );
    await expect(kernel.removeMemory("   ")).rejects.toThrow("thiếu định danh");
    expect(memoryStore.entries).toEqual([entryDeploy]);
    expect(
      journal.entries.filter((e) => e.event === "memory.removed"),
    ).toHaveLength(0);
  });

  it("(b) mục đã xoá KHÔNG còn được tiêm vào prompt của việc agent nữa", async () => {
    const memoryStore = new MemMemoryStore32();
    memoryStore.entries.push(entryDeploy, entryWeather);
    const agentWorker = new RecordingAgentWorker();
    const memoryOn: PolicyConfig = {
      ...defaultPolicyConfig,
      agentMemory: true,
    };
    const { kernel, journal } = makeKernel32(
      memoryOn,
      { agent: agentWorker },
      memoryStore,
    );
    await kernel.removeMemory(memoryEntryId(entryDeploy));
    const job = await kernel.enqueue({
      title: "Deploy bản mới",
      kind: "agent",
      commandLine: "Deploy demo-app lên staging giúp tôi",
    });
    await kernel.runHeartbeat(1);
    expect(agentWorker.receivedPrompts).toHaveLength(1);
    const received = agentWorker.receivedPrompts[0] ?? "";
    expect(received).not.toContain("phải chạy kiểm chứng trước khi phát hành");
    expect(
      journal.entries.filter((e) => e.event === "job.memory.injected"),
    ).toHaveLength(0);
    const after = (await kernel.listJobs()).find((j) => j.id === job.id);
    expect(after?.status).toBe("done");
  });
});

describe("Kernel — ghi vết OpenTelemetry GenAI (cải tiến 29)", () => {
  /** Kho vết giả trong bộ nhớ — cài ngay trong test như các kho giả khác. */
  class MemTraceStore implements TraceStore {
    spans: TraceSpan[] = [];
    async list(): Promise<TraceSpan[]> {
      return [...this.spans];
    }
    async append(span: TraceSpan): Promise<void> {
      this.spans.push(span);
    }
  }

  /** Kho vết giả LUÔN LỖI khi ghi — chứng minh ghi vết hỏng không làm hỏng việc. */
  class BrokenTraceStore implements TraceStore {
    async list(): Promise<TraceSpan[]> {
      return [];
    }
    async append(): Promise<void> {
      throw new Error("đĩa giả lập đầy (dữ kiện giả cho test)");
    }
  }

  /** Worker agent giả CÓ báo usage — kênh cấu trúc duy nhất để span có token. */
  class UsageAgentWorker implements WorkerRunner {
    async run(job: Job): Promise<WorkerResult> {
      return {
        ok: true,
        exitCode: 0,
        output: `agent-fake: đã xử lý prompt "${job.commandLine}".`,
        usage: { model: "model-gia-1", inputTokens: 120, outputTokens: 45 },
      };
    }
  }

  function makeTraceKernel(
    config: PolicyConfig,
    workers: Partial<Record<JobKind, WorkerRunner>>,
    traceStore?: TraceStore,
    verifyWorker?: WorkerRunner,
    traceExporter?: TraceExporter,
  ) {
    const store = new MemStore();
    const journal = new MemJournal();
    const stop = new MemStop();
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const kernel = new Kernel({
      store,
      journal,
      stopSignal: stop,
      workers,
      clock: fixedClock,
      idGen,
      sleeper: noSleep,
      config,
      ...(traceStore ? { traceStore } : {}),
      ...(verifyWorker ? { verifyWorker } : {}),
      ...(traceExporter ? { traceExporter } : {}),
    });
    return { kernel, journal };
  }

  const tracingOn: PolicyConfig = { ...defaultPolicyConfig, tracing: true };

  it("(a) tracing bật: việc shell xong → span gốc execute_tool đúng hình dạng; việc agent có usage → span invoke_agent mang model + token", async () => {
    const traceStore = new MemTraceStore();
    const { kernel } = makeTraceKernel(
      tracingOn,
      { shell: new FakeWorker(), agent: new UsageAgentWorker() },
      traceStore,
    );
    const shellJob = await kernel.enqueue({
      title: "Việc shell giả",
      kind: "shell",
      commandLine: "echo xin-chao-gia",
    });
    const agentJob = await kernel.enqueue({
      title: "Việc agent giả",
      kind: "agent",
      commandLine: "prompt giả cho agent",
    });
    await kernel.runHeartbeat(1);

    expect(traceStore.spans).toHaveLength(2);
    const shellSpan = traceStore.spans.find(
      (span) => span.attributes["ai_os.job.id"] === shellJob.id,
    );
    expect(shellSpan?.name).toBe("execute_tool");
    expect(shellSpan?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(shellSpan?.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(shellSpan?.parentSpanId).toBeUndefined();
    expect(shellSpan?.startTimeUnixNano).toBe(
      String(Date.parse("2026-11-28T00:00:00.000Z") * 1_000_000),
    );
    expect(shellSpan?.endTimeUnixNano).toBe(shellSpan?.startTimeUnixNano);
    expect(shellSpan?.status.code).toBe("STATUS_CODE_OK");
    expect(shellSpan?.attributes["ai_os.exit_code"]).toBe(0);
    // Việc shell không có nguồn token: thuộc tính token vắng hẳn.
    expect(shellSpan?.attributes).not.toHaveProperty(
      "gen_ai.usage.input_tokens",
    );

    const agentSpan = traceStore.spans.find(
      (span) => span.attributes["ai_os.job.id"] === agentJob.id,
    );
    expect(agentSpan?.name).toBe("invoke_agent");
    expect(agentSpan?.attributes["gen_ai.request.model"]).toBe("model-gia-1");
    expect(agentSpan?.attributes["gen_ai.usage.input_tokens"]).toBe(120);
    expect(agentSpan?.attributes["gen_ai.usage.output_tokens"]).toBe(45);
    // Hai lần chạy là hai vết khác nhau.
    expect(agentSpan?.traceId).not.toBe(shellSpan?.traceId);
  });

  it("(b) span KHÔNG chứa nội dung prompt/đầu ra — chỉ độ dài ký tự (content capture tắt)", async () => {
    const traceStore = new MemTraceStore();
    const { kernel } = makeTraceKernel(
      tracingOn,
      { agent: new UsageAgentWorker() },
      traceStore,
    );
    await kernel.enqueue({
      title: "Việc agent bí mật giả",
      kind: "agent",
      commandLine: "PROMPT-BI-MAT-GIA-12345",
    });
    await kernel.runHeartbeat(1);
    expect(traceStore.spans).toHaveLength(1);
    const serialized = JSON.stringify(traceStore.spans);
    expect(serialized).not.toContain("PROMPT-BI-MAT-GIA-12345");
    expect(serialized).not.toContain("đã xử lý prompt");
    const span = traceStore.spans[0];
    expect(span?.attributes["ai_os.prompt.chars"]).toBe(
      "PROMPT-BI-MAT-GIA-12345".length,
    );
    expect(typeof span?.attributes["ai_os.output.chars"]).toBe("number");
  });

  it("(c) tracing TẮT (mặc định): kho được lắp nhưng không span nào được ghi; chưa lắp kho + bật công tắc cũng không lỗi", async () => {
    const traceStore = new MemTraceStore();
    const off = makeTraceKernel(
      defaultPolicyConfig,
      { shell: new FakeWorker() },
      traceStore,
    );
    await off.kernel.enqueue({
      title: "Việc shell giả",
      kind: "shell",
      commandLine: "echo tat-tracing",
    });
    await off.kernel.runHeartbeat(1);
    expect(traceStore.spans).toEqual([]);
    const jobsOff = await off.kernel.listJobs();
    expect(jobsOff[0]?.status).toBe("done");

    const noStore = makeTraceKernel(
      tracingOn,
      { shell: new FakeWorker() },
      undefined,
    );
    await noStore.kernel.enqueue({
      title: "Việc shell giả 2",
      kind: "shell",
      commandLine: "echo khong-kho",
    });
    await noStore.kernel.runHeartbeat(1);
    const jobsNoStore = await noStore.kernel.listJobs();
    expect(jobsNoStore[0]?.status).toBe("done");
  });

  it("(e) kho vết LỖI khi ghi: việc vẫn done, nhật ký có job.trace.error, chu kỳ không hỏng", async () => {
    const { kernel, journal } = makeTraceKernel(
      tracingOn,
      { shell: new FakeWorker() },
      new BrokenTraceStore(),
    );
    await kernel.enqueue({
      title: "Việc shell giả",
      kind: "shell",
      commandLine: "echo ghi-vet-loi",
    });
    const summaries = await kernel.runHeartbeat(1);
    expect(summaries[0]?.ran).toBe(1);
    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("done");
    const traceErrors = journal.entries.filter(
      (entry) => entry.event === "job.trace.error",
    );
    expect(traceErrors).toHaveLength(1);
    expect(traceErrors[0]?.message).toContain("đĩa giả lập đầy");
  });

  it("việc có lệnh kiểm chứng: span con execute_tool trỏ về span gốc; kiểm chứng trượt → span gốc ERROR + ai_os.verify_failed", async () => {
    const traceStore = new MemTraceStore();
    const { kernel } = makeTraceKernel(
      tracingOn,
      { shell: new FakeWorker() },
      traceStore,
      new FakeWorker(),
    );
    const okJob = await kernel.enqueue({
      title: "Việc kiểm chứng đạt giả",
      kind: "shell",
      commandLine: "echo dat",
      verifyCommand: "grep -q dat",
    });
    const failJob = await kernel.enqueue({
      title: "Việc kiểm chứng trượt giả",
      kind: "shell",
      commandLine: "echo truot",
      verifyCommand: "mock-fail",
    });
    await kernel.runHeartbeat(1);

    const okSpans = traceStore.spans.filter(
      (span) => span.attributes["ai_os.job.id"] === okJob.id,
    );
    expect(okSpans).toHaveLength(2);
    const okRoot = okSpans.find((span) => span.parentSpanId === undefined);
    const okChild = okSpans.find((span) => span.parentSpanId !== undefined);
    expect(okChild?.parentSpanId).toBe(okRoot?.spanId);
    expect(okChild?.traceId).toBe(okRoot?.traceId);
    expect(okChild?.attributes["ai_os.verify"]).toBe(true);
    expect(okChild?.status.code).toBe("STATUS_CODE_OK");
    expect(okRoot?.status.code).toBe("STATUS_CODE_OK");

    const failSpans = traceStore.spans.filter(
      (span) => span.attributes["ai_os.job.id"] === failJob.id,
    );
    expect(failSpans).toHaveLength(2);
    const failRoot = failSpans.find((span) => span.parentSpanId === undefined);
    expect(failRoot?.status.code).toBe("STATUS_CODE_ERROR");
    expect(failRoot?.attributes["ai_os.verify_failed"]).toBe(true);
  });

  it("tracesForJob lọc đúng việc + sắp theo thời gian; listTraces chưa lắp kho → lỗi rõ ràng", async () => {
    const traceStore = new MemTraceStore();
    const { kernel } = makeTraceKernel(
      tracingOn,
      { shell: new FakeWorker() },
      traceStore,
    );
    const jobA = await kernel.enqueue({
      title: "Việc A giả",
      kind: "shell",
      commandLine: "echo a",
    });
    await kernel.enqueue({
      title: "Việc B giả",
      kind: "shell",
      commandLine: "echo b",
    });
    await kernel.runHeartbeat(1);
    const spansA = await kernel.tracesForJob(jobA.id);
    expect(spansA).toHaveLength(1);
    expect(spansA[0]?.attributes["ai_os.job.id"]).toBe(jobA.id);
    expect(await kernel.tracesForJob("job-khong-ton-tai")).toEqual([]);

    const noStore = makeTraceKernel(tracingOn, { shell: new FakeWorker() });
    await expect(noStore.kernel.listTraces()).rejects.toThrow(
      "chưa được lắp",
    );
  });
});

describe("Kernel — xuất vết OTLP ra collector ngoài (cải tiến 38, gom lô 42)", () => {
  /** Kho vết giả trong bộ nhớ (bản riêng của describe này như quy ước các describe khác). */
  class MemTraceStore38 implements TraceStore {
    spans: TraceSpan[] = [];
    async list(): Promise<TraceSpan[]> {
      return [...this.spans];
    }
    async append(span: TraceSpan): Promise<void> {
      this.spans.push(span);
    }
  }

  /** Bộ xuất giả GHI LẠI từng LÔ span được đẩy — để đối chiếu với kho vết và đếm số lần gọi. */
  class CapturingExporter implements TraceExporter {
    batches: TraceSpan[][] = [];
    async exportSpans(spans: TraceSpan[]): Promise<void> {
      this.batches.push([...spans]);
    }
    /** Mọi span đã xuất, phẳng theo thứ tự các lô — tiện đối chiếu với kho vết. */
    get spans(): TraceSpan[] {
      return this.batches.flat();
    }
  }

  /** Bộ xuất giả LUÔN LỖI — chứng minh xuất hỏng không làm hỏng việc. */
  class BrokenExporter implements TraceExporter {
    async exportSpans(): Promise<void> {
      throw new Error("collector giả lập không tới được (dữ kiện giả cho test)");
    }
  }

  /** Worker agent giả có báo usage và NHẠI prompt vào đầu ra — mồi cho test không-rò-nội-dung. */
  class EchoUsageAgentWorker implements WorkerRunner {
    async run(job: Job): Promise<WorkerResult> {
      return {
        ok: true,
        exitCode: 0,
        output: `agent-fake: đã xử lý prompt "${job.commandLine}".`,
        usage: { model: "model-gia-1", inputTokens: 10, outputTokens: 5 },
      };
    }
  }

  function makeKernel38(
    config: PolicyConfig,
    workers: Partial<Record<JobKind, WorkerRunner>>,
    traceStore?: TraceStore,
    traceExporter?: TraceExporter,
    verifyWorker?: WorkerRunner,
  ) {
    const store = new MemStore();
    const journal = new MemJournal();
    const stop = new MemStop();
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const kernel = new Kernel({
      store,
      journal,
      stopSignal: stop,
      workers,
      clock: fixedClock,
      idGen,
      sleeper: noSleep,
      config,
      ...(traceStore ? { traceStore } : {}),
      ...(traceExporter ? { traceExporter } : {}),
      ...(verifyWorker ? { verifyWorker } : {}),
    });
    return { kernel, journal };
  }

  const exportOn: PolicyConfig = {
    ...defaultPolicyConfig,
    tracing: true,
    tracingExport: { url: "http://localhost:4318/v1/traces", timeoutMs: 1000 },
  };

  it("(a) xuất bật: các span của lần chạy được đẩy trong ĐÚNG MỘT lô sau khi ghi kho — đủ cả span gốc + span con kiểm chứng, đúng thứ tự", async () => {
    const traceStore = new MemTraceStore38();
    const exporter = new CapturingExporter();
    const { kernel } = makeKernel38(
      exportOn,
      { shell: new FakeWorker() },
      traceStore,
      exporter,
      new FakeWorker(),
    );
    await kernel.enqueue({
      title: "Việc shell giả",
      kind: "shell",
      commandLine: "echo xin-chao-gia",
      verifyCommand: "grep -q xin-chao",
    });
    await kernel.runHeartbeat(1);
    expect(traceStore.spans).toHaveLength(2);
    // Gom lô (cải tiến 42): đúng MỘT lần gọi bộ xuất cho cả lần
    // chạy, lô chứa đúng các span của kho, cùng thứ tự ghi.
    expect(exporter.batches).toHaveLength(1);
    expect(exporter.batches[0]).toEqual(traceStore.spans);
    expect(exporter.spans[0]?.parentSpanId).toBeUndefined();
    expect(exporter.spans[1]?.parentSpanId).toBe(exporter.spans[0]?.spanId);
  });

  it("(b) payload xuất KHÔNG chứa nội dung prompt/đầu ra — đường xuất giữ nguyên content capture TẮT", async () => {
    const traceStore = new MemTraceStore38();
    const exporter = new CapturingExporter();
    const { kernel } = makeKernel38(
      exportOn,
      { agent: new EchoUsageAgentWorker() },
      traceStore,
      exporter,
    );
    await kernel.enqueue({
      title: "Việc agent bí mật giả",
      kind: "agent",
      commandLine: "PROMPT-BI-MAT-GIA-67890",
    });
    await kernel.runHeartbeat(1);
    expect(exporter.spans).toHaveLength(1);
    const payloadJson = JSON.stringify(
      exporter.batches.map((batch) => buildOtlpTracePayloadForSpans(batch)),
    );
    expect(payloadJson).not.toContain("PROMPT-BI-MAT-GIA-67890");
    expect(payloadJson).not.toContain("đã xử lý prompt");
    // Payload vẫn mang đủ siêu dữ liệu để collector dùng:
    expect(payloadJson).toContain("invoke_agent");
    expect(payloadJson).toContain("model-gia-1");
  });

  it("(c) bộ xuất LỖI: việc vẫn done, nhật ký có ĐÚNG MỘT job.trace.export_failed cho cả lô (ghi rõ số span), không có job.trace.error", async () => {
    const traceStore = new MemTraceStore38();
    const { kernel, journal } = makeKernel38(
      exportOn,
      { shell: new FakeWorker() },
      traceStore,
      new BrokenExporter(),
      new FakeWorker(),
    );
    await kernel.enqueue({
      title: "Việc shell giả",
      kind: "shell",
      commandLine: "echo xac-minh",
      verifyCommand: "grep -q xac",
    });
    const summaries = await kernel.runHeartbeat(1);
    expect(summaries[0]?.ran).toBe(1);
    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("done");
    // File vết tại chỗ vẫn đủ 2 span — chỉ đường ra ngoài hỏng.
    expect(traceStore.spans).toHaveLength(2);
    const exportFailures = journal.entries.filter(
      (entry) => entry.event === "job.trace.export_failed",
    );
    // Gom lô: cả lần chạy hỏng xuất chung một sự kiện, thông
    // điệp nói rõ lô có 2 span và mang lý do của bộ xuất.
    expect(exportFailures).toHaveLength(1);
    expect(exportFailures[0]?.message).toContain("lô 2 span");
    expect(exportFailures[0]?.message).toContain("collector giả lập");
    expect(
      journal.entries.filter((entry) => entry.event === "job.trace.error"),
    ).toEqual([]);
  });

  it("(d) cấu hình tracingExport vắng/null (dù bộ xuất được lắp): không span nào được xuất, kho vẫn ghi như thường", async () => {
    const traceStore = new MemTraceStore38();
    const exporter = new CapturingExporter();
    const { kernel } = makeKernel38(
      { ...defaultPolicyConfig, tracing: true },
      { shell: new FakeWorker() },
      traceStore,
      exporter,
    );
    await kernel.enqueue({
      title: "Việc shell giả",
      kind: "shell",
      commandLine: "echo khong-xuat",
    });
    await kernel.runHeartbeat(1);
    expect(traceStore.spans).toHaveLength(1);
    expect(exporter.spans).toEqual([]);
    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("done");
  });

  it("(d2) cấu hình xuất bật nhưng KHÔNG lắp bộ xuất: việc chạy bình thường, kho vẫn ghi, không lỗi", async () => {
    const traceStore = new MemTraceStore38();
    const { kernel, journal } = makeKernel38(
      exportOn,
      { shell: new FakeWorker() },
      traceStore,
      undefined,
    );
    await kernel.enqueue({
      title: "Việc shell giả",
      kind: "shell",
      commandLine: "echo khong-bo-xuat",
    });
    await kernel.runHeartbeat(1);
    expect(traceStore.spans).toHaveLength(1);
    const jobs = await kernel.listJobs();
    expect(jobs[0]?.status).toBe("done");
    expect(
      journal.entries.filter(
        (entry) => entry.event === "job.trace.export_failed",
      ),
    ).toEqual([]);
  });
});

describe("Kernel — trần tiêm lấy từ cấu hình (cải tiến 31)", () => {
  /** Worker trả đầu ra cố định theo đúng dòng lệnh — mỗi việc phụ thuộc một bản riêng. */
  class OutputByCommandWorker implements WorkerRunner {
    constructor(private readonly outputs: Record<string, string>) {}
    async run(job: Job): Promise<WorkerResult> {
      return {
        ok: true,
        exitCode: 0,
        output: this.outputs[job.commandLine] ?? "",
      };
    }
  }

  /** Kho nhớ giả — bản sao tối thiểu của bản trong describe cải tiến 28. */
  class MemMemoryStore31 implements MemoryStore {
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

  function makeKernel31(
    config: PolicyConfig,
    workers: Partial<Record<JobKind, WorkerRunner>>,
    memoryStore?: MemMemoryStore31,
  ) {
    const store = new MemStore();
    const journal = new MemJournal();
    const stop = new MemStop();
    let counter = 0;
    const idGen: IdGen = { next: () => `job-${(counter += 1)}` };
    const kernel = new Kernel({
      store,
      journal,
      stopSignal: stop,
      workers,
      clock: fixedClock,
      idGen,
      sleeper: noSleep,
      config,
      ...(memoryStore ? { memoryStore } : {}),
    });
    return { kernel, journal };
  }

  it("(b) trần ngữ cảnh phụ thuộc trong config nhỏ hơn mặc định: prompt cắt đúng trần mới, ghi chú nêu trần tổng mới, số byte tiêm khớp", async () => {
    // Bốn việc phụ thuộc, mỗi việc đầu ra 600 ký tự ASCII phân biệt
    // được bằng tiền tố riêng. Trần mới: 100/phần, 250 tổng →
    // phần 1 + phần 2 mỗi phần 100, phần 3 chỉ còn 50, phần 4 bị
    // bỏ qua kèm ghi chú cuối khối nêu đúng 250.
    const outputs: Record<string, string> = {};
    for (const n of [1, 2, 3, 4]) {
      outputs[`sinh-${n}`] = `dep${n}:${"x".repeat(595)}`;
    }
    const agentWorker = new PromptRecordingWorker();
    const { kernel, journal } = makeKernel31(
      {
        ...defaultPolicyConfig,
        agentContextPerDependencyChars: 100,
        agentContextTotalChars: 250,
      },
      { shell: new OutputByCommandWorker(outputs), agent: agentWorker },
    );
    const depIds: string[] = [];
    for (const n of [1, 2, 3, 4]) {
      const dep = await kernel.enqueue({
        title: `Việc phụ thuộc ${n}`,
        kind: "shell",
        commandLine: `sinh-${n}`,
      });
      depIds.push(dep.id);
    }
    const agentJob = await kernel.enqueue({
      title: "Đọc tất cả",
      kind: "agent",
      commandLine: "Đọc và tóm tắt",
      dependsOn: depIds,
    });
    await kernel.runHeartbeat(2);

    const received = agentWorker.receivedPrompts[0] ?? "";
    // Phần 1 bị cắt ở trần mỗi phần 100: tiền tố còn, đuôi x dài không trọn.
    expect(received).toContain("dep1:");
    expect(received).toContain("đã bị cắt bớt cho vừa trần ngữ cảnh");
    // Phần 4 bị bỏ qua vì chạm trần tổng — ghi chú nêu ĐÚNG trần mới 250.
    expect(received).not.toContain("dep4:");
    expect(received).toContain(
      "đã chạm trần tổng ngữ cảnh 250 ký tự",
    );
    const done = journal.entries.find(
      (e) => e.event === "job.done" && e.jobId === agentJob.id,
    );
    // 100 + 100 + 50 = 250 byte (toàn ASCII nên byte = ký tự).
    expect(done?.metrics?.injectedContextBytes).toBe(250);
  });

  it("(b) trần bộ nhớ trong config nhỏ hơn mặc định: khối nhớ cắt đúng trần mới, ghi chú nêu trần tổng mới, số byte tiêm khớp", async () => {
    const memoryStore = new MemMemoryStore31();
    // Bốn mục cùng liên quan ("deploy"), nội dung 100 ký tự ASCII
    // phân biệt bằng ký tự lặp riêng. Trần mới: 50/mục, 120 tổng →
    // mục 1 + mục 2 mỗi mục 50, mục 3 còn 20, mục 4 bị bỏ qua.
    for (const [i, ch] of ["a", "b", "c", "d"].entries()) {
      memoryStore.entries.push({
        topic: `deploy đợt ${i + 1}`,
        content: `deploy ${ch.repeat(93)}`,
        source: "job-cu",
        at: `2026-11-29T0${i + 1}:00:00.000Z`,
      });
    }
    const agentWorker = new PromptRecordingWorker();
    const { kernel, journal } = makeKernel31(
      {
        ...defaultPolicyConfig,
        agentMemory: true,
        memoryPerEntryChars: 50,
        memoryTotalChars: 120,
      },
      { agent: agentWorker },
      memoryStore,
    );
    const job = await kernel.enqueue({
      title: "Deploy tiếp",
      kind: "agent",
      commandLine: "deploy bản mới lên staging",
    });
    await kernel.runHeartbeat(1);

    const received = agentWorker.receivedPrompts[0] ?? "";
    expect(received).toContain("Bộ nhớ dự án");
    expect(received).toContain("đã bị cắt bớt cho vừa trần");
    expect(received).toContain(
      "đã chạm trần tổng bộ nhớ 120 ký tự",
    );
    const done = journal.entries.find(
      (e) => e.event === "job.done" && e.jobId === job.id,
    );
    // 50 + 50 + 20 = 120 byte (toàn ASCII).
    expect(done?.metrics?.injectedMemoryBytes).toBe(120);
  });

  it("(a) không đặt khoá trần trong config (mặc định): trần cũ 3.000 vẫn áp — đầu ra 7.300 ký tự tiêm đúng 3.000 byte", async () => {
    const LONG_OUTPUT = Array.from({ length: 120 }, (_, i) =>
      `dong-so-${String(i).padStart(3, "0")} ${"y".repeat(50)}`,
    ).join("\n");
    const agentWorker = new PromptRecordingWorker();
    const { kernel, journal } = makeKernel31(defaultPolicyConfig, {
      shell: new OutputByCommandWorker({ "sinh-dai": LONG_OUTPUT }),
      agent: agentWorker,
    });
    const dep = await kernel.enqueue({
      title: "Việc nói nhiều",
      kind: "shell",
      commandLine: "sinh-dai",
    });
    const agentJob = await kernel.enqueue({
      title: "Đọc kết quả",
      kind: "agent",
      commandLine: "Đọc và tóm tắt",
      dependsOn: [dep.id],
    });
    await kernel.runHeartbeat(2);
    const done = journal.entries.find(
      (e) => e.event === "job.done" && e.jobId === agentJob.id,
    );
    expect(done?.metrics?.injectedContextBytes).toBe(3_000);
  });
});

describe("Kernel — nhiều hàng đợi (cải tiến 47)", () => {
  const config47: PolicyConfig = {
    ...defaultPolicyConfig,
    maxJobsPerCycle: 10,
    budgetPerCycle: 100,
    queues: {
      batch: { maxJobsPerCycle: 1, budgetPerCycle: 100 },
      urgent: { maxJobsPerCycle: 5, budgetPerCycle: 5 },
    },
  };

  it("nạp việc vào hàng đợi đã khai báo: việc mang đúng tên hàng đợi và ghi chú trong nhật ký", async () => {
    const { kernel, journal } = makeKernel(config47);
    const job = await kernel.enqueue({
      title: "Việc lô",
      kind: "mock",
      commandLine: "date",
      queue: "batch",
    });
    expect(job.queue).toBe("batch");
    const enqueued = journal.entries.find((e) => e.event === "job.enqueued");
    expect(enqueued?.message).toContain("hàng đợi: batch");
  });

  it("không nêu hàng đợi: việc vào \"default\" và thông điệp nạp việc giữ nguyên như trước (không ghi chú hàng đợi)", async () => {
    const { kernel, journal } = makeKernel(config47);
    const job = await kernel.enqueue({
      title: "Việc thường",
      kind: "mock",
      commandLine: "date",
    });
    expect(job.queue).toBe("default");
    const enqueued = journal.entries.find((e) => e.event === "job.enqueued");
    expect(enqueued?.message).not.toContain("hàng đợi:");
  });

  it("nạp vào hàng đợi CHƯA khai báo bị từ chối ngay với lỗi liệt kê các hàng đợi hiện có; không việc nào được tạo", async () => {
    const { kernel } = makeKernel(config47);
    await expect(
      kernel.enqueue({
        title: "Việc mồ côi",
        kind: "mock",
        commandLine: "date",
        queue: "ghost",
      }),
    ).rejects.toThrow('hàng đợi "ghost" chưa được khai báo');
    await expect(
      kernel.enqueue({
        title: "Việc mồ côi",
        kind: "mock",
        commandLine: "date",
        queue: "ghost",
      }),
    ).rejects.toThrow("default, batch, urgent");
    expect(await kernel.listJobs()).toHaveLength(0);
  });

  it("khi cấu hình không khai hàng đợi nào, mọi tên khác \"default\" đều bị từ chối", async () => {
    const { kernel } = makeKernel(defaultPolicyConfig);
    await expect(
      kernel.enqueue({
        title: "Việc lạ",
        kind: "mock",
        commandLine: "date",
        queue: "batch",
      }),
    ).rejects.toThrow('hàng đợi "batch" chưa được khai báo');
  });

  it("trần RIÊNG của hàng đợi chạy đúng đầu-cuối: batch trần 1 việc/chu kỳ — việc thứ hai chờ chu kỳ sau, việc default không bị ảnh hưởng", async () => {
    const { kernel } = makeKernel(config47);
    await kernel.enqueue({ title: "Lô 1", kind: "mock", commandLine: "date", queue: "batch" });
    await kernel.enqueue({ title: "Lô 2", kind: "mock", commandLine: "date", queue: "batch" });
    await kernel.enqueue({ title: "Thường", kind: "mock", commandLine: "date" });
    const summaries = await kernel.runHeartbeat(2);
    expect(summaries.map((s) => s.ran)).toEqual([2, 1]);
    const statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["done", "done", "done"]);
  });

  it("ngân sách RIÊNG của hàng đợi chạy đúng đầu-cuối: urgent ngân sách 5/chu kỳ — việc cost 4 thứ hai phải chờ chu kỳ sau", async () => {
    const { kernel } = makeKernel(config47);
    await kernel.enqueue({ title: "Gấp 1", kind: "mock", commandLine: "date", cost: 4, queue: "urgent" });
    await kernel.enqueue({ title: "Gấp 2", kind: "mock", commandLine: "date", cost: 4, queue: "urgent" });
    const summaries = await kernel.runHeartbeat(2);
    expect(summaries.map((s) => s.ran)).toEqual([1, 1]);
    const statuses = (await kernel.listJobs()).map((j) => j.status);
    expect(statuses).toEqual(["done", "done"]);
  });

  it("status() có thống kê theo hàng đợi: hàng đợi đã khai nhưng chưa có việc vẫn hiện với số 0", async () => {
    const { kernel } = makeKernel(config47);
    await kernel.enqueue({ title: "Lô", kind: "mock", commandLine: "date", queue: "batch" });
    await kernel.enqueue({ title: "Thường", kind: "mock", commandLine: "date" });
    await kernel.runHeartbeat(1);
    const status = await kernel.status();
    expect(status.queues.default?.done).toBe(1);
    expect(status.queues.batch?.done).toBe(1);
    expect(status.queues.urgent?.queued).toBe(0);
    expect(status.queues.urgent?.done).toBe(0);
  });

  it("không khai hàng đợi nào: status().queues chỉ có \"default\" — tương thích ngược", async () => {
    const { kernel } = makeKernel(defaultPolicyConfig);
    await kernel.enqueue({ title: "A", kind: "mock", commandLine: "date" });
    const status = await kernel.status();
    expect(Object.keys(status.queues)).toEqual(["default"]);
    expect(status.queues.default?.queued).toBe(1);
  });
});
