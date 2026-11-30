import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJob, type Job } from "../domain/job.js";
import {
  buildIsolatedArgvLaunch,
  isolationNote,
  type IsolatedLaunch,
  type JobIsolator,
  type WrapContext,
} from "./isolation.js";
import { ShellWorker } from "./shellWorker.js";
import { SandboxWorkerEnvironment } from "./workerEnvironment.js";

// Môi trường cha GIẢ có chủ đích: chứa cả biến an toàn (phải được giữ)
// lẫn biến bí mật theo mọi họ nhạy cảm (phải bị gột sạch). Tiêm vào cổng
// môi trường để test không đụng vào process.env thật của tiến trình test.
const PARENT_ENV: NodeJS.ProcessEnv = {
  PATH: "/usr/bin:/bin",
  LANG: "vi_VN.UTF-8",
  TZ: "Asia/Tokyo",
  USER: "nguoi-kiem-thu",
  FAKE_API_KEY: "gia-tri-bi-mat-key",
  GITHUB_TOKEN: "gia-tri-bi-mat-token",
  APP_SECRET: "gia-tri-bi-mat-secret",
  DB_PASSWORD: "gia-tri-bi-mat-password",
  AWS_ACCESS_KEY_ID: "gia-tri-bi-mat-aws",
  HOME: "/nha-that-cua-tien-trinh-cha",
};

function shellJob(id: string, commandLine: string): Job {
  return createJob({
    id,
    title: "Việc shell kiểm thử",
    kind: "shell",
    commandLine,
    cost: 1,
    createdAt: "2026-11-28T00:00:00.000Z",
  });
}

describe("ShellWorker — môi trường chạy đã thắt chặt", () => {
  let sandboxRoot: string;

  beforeEach(async () => {
    sandboxRoot = await mkdtemp(join(tmpdir(), "ai-os-sandbox-test-"));
  });

  afterEach(async () => {
    await rm(sandboxRoot, { recursive: true, force: true });
  });

  function makeWorker(memoryLimitMb = 512): ShellWorker {
    return new ShellWorker(5000, {
      environment: new SandboxWorkerEnvironment(sandboxRoot, PARENT_ENV),
      memoryLimitMb,
    });
  }

  it("gột biến môi trường: worker chỉ thấy danh sách an toàn + HOME riêng, không thấy bí mật của cha", async () => {
    const job = shellJob("job-env-1", "env");
    const result = await makeWorker().run(job);
    expect(result.ok).toBe(true);
    const out = result.output;
    // Danh sách an toàn đi qua nguyên vẹn:
    expect(out).toContain("PATH=/usr/bin:/bin");
    expect(out).toContain("LANG=vi_VN.UTF-8");
    expect(out).toContain("TZ=Asia/Tokyo");
    expect(out).toContain("USER=nguoi-kiem-thu");
    // HOME bị thay bằng thư mục riêng của việc, không phải nhà của cha:
    expect(out).toContain(`HOME=${join(sandboxRoot, "job-env-1")}`);
    expect(out).not.toContain("/nha-that-cua-tien-trinh-cha");
    // Mọi họ biến nhạy cảm đều bị gột — cả TÊN lẫn GIÁ TRỊ:
    for (const leaked of [
      "FAKE_API_KEY",
      "GITHUB_TOKEN",
      "APP_SECRET",
      "DB_PASSWORD",
      "AWS_ACCESS_KEY_ID",
      "gia-tri-bi-mat",
    ]) {
      expect(out).not.toContain(leaked);
    }
  });

  it("chạy trong thư mục riêng của việc dưới gốc hộp cát (cwd đúng)", async () => {
    const job = shellJob("job-cwd-1", "pwd");
    const result = await makeWorker().run(job);
    expect(result.ok).toBe(true);
    expect(result.output.trim()).toBe(join(sandboxRoot, "job-cwd-1"));
  });

  it("hai việc khác nhau chạy trong hai thư mục riêng khác nhau", async () => {
    const worker = makeWorker();
    const a = await worker.run(shellJob("job-a", "pwd"));
    const b = await worker.run(shellJob("job-b", "pwd"));
    expect(a.output.trim()).toBe(join(sandboxRoot, "job-a"));
    expect(b.output.trim()).toBe(join(sandboxRoot, "job-b"));
  });

  it("việc ghi file theo đường tương đối: file nằm trong thư mục riêng của việc, không thoát ra thư mục chạy của OS", async () => {
    const job = shellJob("job-file-1", "echo noi-dung-rieng > hello.txt");
    const result = await makeWorker().run(job);
    expect(result.ok).toBe(true);
    // File nằm đúng trong hộp của việc:
    const inside = join(sandboxRoot, "job-file-1", "hello.txt");
    await expect(readFile(inside, "utf8")).resolves.toContain("noi-dung-rieng");
    // Và KHÔNG xuất hiện ở thư mục làm việc của tiến trình cha (nơi OS chạy):
    await expect(
      stat(join(process.cwd(), "hello.txt")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("việc ăn bộ nhớ quá giới hạn cấu hình thì failed kèm lý do rõ ràng", async () => {
    // Trần 128MB; việc xin cấp phát 300MB bằng python3 — hệ điều hành từ
    // chối cấp phát (MemoryError), việc phải failed và đầu ra phải nêu rõ
    // lý do là vượt giới hạn bộ nhớ.
    const job = shellJob(
      "job-mem-1",
      "python3 -c \"x = bytearray(300*1024*1024); print(len(x))\"",
    );
    const result = await makeWorker(128).run(job);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("vượt giới hạn bộ nhớ 128MB");
    expect(result.output).toContain("ulimit -v");
  });

  it("việc nhẹ chạy bình thường dưới cùng giới hạn bộ nhớ (trần không chặn oan)", async () => {
    const job = shellJob("job-mem-2", "echo nhe-nhang");
    const result = await makeWorker(128).run(job);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("nhe-nhang");
  });

  it("giới hạn bộ nhớ <= 0 nghĩa là không áp ulimit: việc vẫn chạy và không có ghi chú bộ nhớ", async () => {
    const job = shellJob(
      "job-mem-3",
      "python3 -c \"x = bytearray(300*1024*1024); print(len(x))\"",
    );
    const result = await makeWorker(0).run(job);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("314572800");
    expect(result.output).not.toContain("ulimit");
  });
});

describe("ShellWorker — trần thời gian riêng của việc", () => {
  let sandboxRoot: string;

  beforeEach(async () => {
    sandboxRoot = await mkdtemp(join(tmpdir(), "ai-os-timeout-test-"));
  });

  afterEach(async () => {
    await rm(sandboxRoot, { recursive: true, force: true });
  });

  function workerWithDefault(defaultTimeoutMs: number): ShellWorker {
    return new ShellWorker(defaultTimeoutMs, {
      environment: new SandboxWorkerEnvironment(sandboxRoot, PARENT_ENV),
      memoryLimitMb: 512,
    });
  }

  function timedJob(
    id: string,
    commandLine: string,
    timeoutMs?: number,
  ): Job {
    return createJob({
      id,
      title: "Việc có trần riêng",
      kind: "shell",
      commandLine,
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
      timeoutMs,
    });
  }

  it("việc ngủ 5 giây với trần riêng 1 giây bị cắt đúng ở trần riêng (không phải trần mặc định 5 giây)", async () => {
    const job = timedJob("job-tmo-1", "sleep 5", 1000);
    const started = Date.now();
    const result = await workerWithDefault(5000).run(job);
    const elapsed = Date.now() - started;
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.output).toContain("quá thời gian cho phép 1 giây");
    // Bị cắt quanh 1 giây — nếu trần riêng bị bỏ qua, việc sẽ chạy tới
    // ~5 giây (ngủ xong hoặc chạm trần mặc định 5000ms).
    expect(elapsed).toBeLessThan(4000);
  });

  it("việc nhanh dưới trần riêng chạy xong bình thường, không bị đánh dấu quá trần", async () => {
    const job = timedJob("job-tmo-2", "echo nhanh", 1000);
    const result = await workerWithDefault(5000).run(job);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("nhanh");
    expect(result.timedOut).toBeUndefined();
  });

  it("trần riêng DÀI hơn trần mặc định thì trần riêng thắng: việc ngủ 1 giây sống qua trần mặc định 200ms", async () => {
    const job = timedJob("job-tmo-3", "sleep 1", 5000);
    const result = await workerWithDefault(200).run(job);
    expect(result.ok).toBe(true);
    expect(result.timedOut).toBeUndefined();
  });

  it("việc không đặt trần riêng thì dùng trần mặc định của OS như trước", async () => {
    const job = timedJob("job-tmo-4", "sleep 5");
    const result = await workerWithDefault(200).run(job);
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.output).toContain("quá thời gian cho phép 0.2 giây");
    expect(result.output).toContain("quá thời gian tối đa 200ms");
  });
});

describe("ShellWorker — tầng cách ly mức hệ điều hành (bộ bọc giả)", () => {
  let sandboxRoot: string;

  beforeEach(async () => {
    sandboxRoot = await mkdtemp(join(tmpdir(), "ai-os-isolation-test-"));
  });

  afterEach(async () => {
    await rm(sandboxRoot, { recursive: true, force: true });
  });

  function workerWithIsolator(isolator?: JobIsolator): ShellWorker {
    return new ShellWorker(5000, {
      environment: new SandboxWorkerEnvironment(sandboxRoot, PARENT_ENV),
      memoryLimitMb: 512,
      isolator,
    });
  }

  it("worker chạy đúng lệnh khởi chạy mà bộ bọc trả (dấu bọc xuất hiện trong đầu ra) và ghi mức cách ly vào kết quả", async () => {
    // Bộ bọc giả mức "namespaces": chèn một dòng dấu TRƯỚC lệnh gốc —
    // nếu worker bỏ qua lệnh bọc mà chạy thẳng sh -c như cũ, dấu này
    // không bao giờ xuất hiện trong đầu ra.
    const markingIsolator: JobIsolator = {
      async wrap(commandLine: string): Promise<IsolatedLaunch> {
        return {
          file: "sh",
          args: ["-c", `echo DA-BOC-CACH-LY; ${commandLine}`],
          level: "namespaces",
          note: isolationNote("namespaces"),
        };
      },
      // Đường bọc argv (worker agent dùng): các test ở đây là của
      // worker shell nên chỉ cần uỷ cho bộ dựng thật ở mức tương ứng.
      async wrapArgv(argv: readonly string[]): Promise<IsolatedLaunch> {
        return buildIsolatedArgvLaunch(argv, {
          network: true,
          mount: true,
        });
      },
    };
    const job = shellJob("job-iso-1", "echo viec-that");
    const result = await workerWithIsolator(markingIsolator).run(job);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("DA-BOC-CACH-LY");
    expect(result.output).toContain("viec-that");
    // Mức cách ly ghi vào kết quả (để nhân ghi sự kiện job.isolation)
    // và nối dòng ghi chú vào cuối đầu ra:
    expect(result.isolation).toEqual({
      level: "namespaces",
      note: isolationNote("namespaces"),
    });
    expect(result.output).toContain("[cách ly: mạng tắt + mount riêng");
  });

  it("cách ly không khả dụng (mức none): việc vẫn chạy bình thường qua cổng môi trường, kết quả ghi rõ mức none", async () => {
    const noneIsolator: JobIsolator = {
      async wrap(commandLine: string): Promise<IsolatedLaunch> {
        return {
          file: "sh",
          args: ["-c", commandLine],
          level: "none",
          note: isolationNote("none"),
        };
      },
      async wrapArgv(argv: readonly string[]): Promise<IsolatedLaunch> {
        return buildIsolatedArgvLaunch(argv, {
          network: false,
          mount: false,
        });
      },
    };
    const job = shellJob("job-iso-2", "echo van-chay-duoc");
    const result = await workerWithIsolator(noneIsolator).run(job);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("van-chay-duoc");
    expect(result.isolation?.level).toBe("none");
    expect(result.output).toContain("chỉ cổng môi trường");
  });

  it("việc FAILED trong namespace vẫn mang theo mức cách ly trong kết quả (không mất dấu khi lỗi)", async () => {
    const noneIsolator: JobIsolator = {
      async wrap(commandLine: string): Promise<IsolatedLaunch> {
        return {
          file: "sh",
          args: ["-c", commandLine],
          level: "network",
          note: isolationNote("network"),
        };
      },
      async wrapArgv(argv: readonly string[]): Promise<IsolatedLaunch> {
        return buildIsolatedArgvLaunch(argv, {
          network: true,
          mount: false,
        });
      },
    };
    const job = shellJob("job-iso-3", "false");
    const result = await workerWithIsolator(noneIsolator).run(job);
    expect(result.ok).toBe(false);
    expect(result.isolation?.level).toBe("network");
    expect(result.output).toContain("[cách ly: mạng tắt");
  });

  it("không lắp bộ bọc: kết quả KHÔNG có trường isolation — hành vi cũ nguyên vẹn", async () => {
    const job = shellJob("job-iso-4", "echo nhu-cu");
    const result = await workerWithIsolator(undefined).run(job);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("nhu-cu");
    expect(result.isolation).toBeUndefined();
    expect(result.output).not.toContain("[cách ly:");
  });

  it("worker truyền THƯ MỤC VIỆC vào bối cảnh bọc (mức jail cần nó làm vùng ghi duy nhất)", async () => {
    const seenContexts: (WrapContext | undefined)[] = [];
    const capturingIsolator: JobIsolator = {
      async wrap(
        commandLine: string,
        context?: WrapContext,
      ): Promise<IsolatedLaunch> {
        seenContexts.push(context);
        return {
          file: "sh",
          args: ["-c", commandLine],
          level: "jail",
          note: isolationNote("jail"),
        };
      },
      async wrapArgv(argv: readonly string[]): Promise<IsolatedLaunch> {
        return buildIsolatedArgvLaunch(argv, {
          network: false,
          mount: false,
        });
      },
    };
    const job = shellJob("job-ctx-1", "echo boi-canh");
    const result = await workerWithIsolator(capturingIsolator).run(job);
    expect(result.ok).toBe(true);
    // Thư mục việc = <gốc hộp cát>/<tên thư mục việc> do cổng môi trường cấp:
    expect(seenContexts).toEqual([
      { workDir: join(sandboxRoot, "job-ctx-1") },
    ]);
    expect(result.isolation?.level).toBe("jail");
  });

  it("sau unshare + PID namespace vẫn phải giết bằng SIGKILL: việc lờ SIGTERM bị cắt đúng trần ở mức jail+pid (hồi quy)", async () => {
    // Bản thu nhỏ của kỷ luật giết sau unshare, nay thêm --pid
    // --fork: lớp bọc giả đặt SIGTERM thành "bỏ qua" (SIG_IGN giữ
    // nguyên qua exec, như unshare chặn SIGTERM khi chờ việc con)
    // rồi exec sang sleep 30. Nếu worker chọn SIGTERM cho mức
    // jail+pid, sleep không bao giờ chết và test treo; SIGKILL —
    // cộng --kill-child ở bản thật — mới cắt được đúng trần.
    const termIgnoringIsolator: JobIsolator = {
      async wrap(): Promise<IsolatedLaunch> {
        return {
          file: "sh",
          args: ["-c", "trap '' TERM; exec sleep 30"],
          level: "jail+pid",
          note: isolationNote("jail+pid"),
        };
      },
      async wrapArgv(argv: readonly string[]): Promise<IsolatedLaunch> {
        return buildIsolatedArgvLaunch(argv, {
          network: false,
          mount: false,
        });
      },
    };
    const job = createJob({
      id: "job-iso-pid-1",
      title: "Việc lờ SIGTERM trong jail+pid",
      kind: "shell",
      commandLine: "sleep 30",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
      timeoutMs: 300,
    });
    const started = Date.now();
    const result = await workerWithIsolator(termIgnoringIsolator).run(job);
    const elapsed = Date.now() - started;
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.isolation?.level).toBe("jail+pid");
    expect(elapsed).toBeLessThan(10_000);
  });
});

describe("ShellWorker — sổ công sức (metrics) của lần chạy", () => {
  let sandboxRoot: string;

  beforeEach(async () => {
    sandboxRoot = await mkdtemp(join(tmpdir(), "ai-os-metrics-test-"));
  });

  afterEach(async () => {
    await rm(sandboxRoot, { recursive: true, force: true });
  });

  function makeWorker(defaultTimeoutMs = 5000): ShellWorker {
    return new ShellWorker(defaultTimeoutMs, {
      environment: new SandboxWorkerEnvironment(sandboxRoot, PARENT_ENV),
      memoryLimitMb: 512,
    });
  }

  it("việc sleep 0.3: thời lượng ghi được nằm trong khoảng hợp lý, CPU/bộ nhớ đo được trên Linux", async () => {
    const job = shellJob("job-metrics-1", "sleep 0.3");
    const result = await makeWorker().run(job);
    expect(result.ok).toBe(true);
    expect(result.metrics).toBeDefined();
    // Ngủ 300ms: thời lượng tường phải ≥ ~250ms và không thể vọt xa.
    expect(result.metrics?.durationMs).toBeGreaterThanOrEqual(250);
    expect(result.metrics?.durationMs).toBeLessThan(3000);
    // Trên Linux /proc đọc được: CPU là số ≥ 0, bộ nhớ đỉnh > 0.
    expect(result.metrics?.cpuMs).not.toBeNull();
    expect(result.metrics?.cpuMs as number).toBeGreaterThanOrEqual(0);
    expect(result.metrics?.peakMemoryBytes).not.toBeNull();
    expect(result.metrics?.peakMemoryBytes as number).toBeGreaterThan(0);
    expect(result.signal).toBeNull();
  });

  it("việc thất bại (exit 3): vẫn có số đo, kèm đúng mã thoát", async () => {
    const job = shellJob("job-metrics-2", "exit 3");
    const result = await makeWorker().run(job);
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(3);
    expect(result.metrics).toBeDefined();
    expect(result.metrics?.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.metrics?.durationMs).toBeLessThan(3000);
  });

  it("việc bị timeout: số đo ghi thời lượng THỰC tới lúc bị giết (≈ trần, không phải 5 giây ngủ)", async () => {
    const job = shellJob("job-metrics-3", "sleep 5");
    const result = await makeWorker(200).run(job);
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.metrics).toBeDefined();
    expect(result.metrics?.durationMs).toBeGreaterThanOrEqual(150);
    expect(result.metrics?.durationMs).toBeLessThan(2000);
    expect(result.signal).toBe("SIGTERM");
  });
});

describe("ShellWorker — stdin cho lần chạy (kênh của bước kiểm chứng, cải tiến 27)", () => {
  let sandboxRoot: string;

  beforeEach(async () => {
    sandboxRoot = await mkdtemp(join(tmpdir(), "ai-os-stdin-test-"));
  });

  afterEach(async () => {
    await rm(sandboxRoot, { recursive: true, force: true });
  });

  function makeWorker(): ShellWorker {
    return new ShellWorker(5000, {
      environment: new SandboxWorkerEnvironment(sandboxRoot, PARENT_ENV),
      memoryLimitMb: 512,
    });
  }

  it("lệnh kiểm chứng đọc được đầu ra của việc qua stdin: grep thấy mẫu → thoát 0", async () => {
    const worker = makeWorker();
    const job = shellJob("job-stdin-1", "grep -q dau-ra-gia");
    const result = await worker.run(job, {
      stdinText: "dong mot\ndau-ra-gia o day\ndong ba\n",
    });
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  it("stdin không chứa mẫu: grep thoát 1 — đúng tín hiệu kiểm chứng trượt", async () => {
    const worker = makeWorker();
    const job = shellJob("job-stdin-2", "grep -q mau-khong-co");
    const result = await worker.run(job, {
      stdinText: "chi co du lieu gia khac\n",
    });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
  });

  it("lệnh không đọc stdin (true) vẫn chạy xong bình thường khi có stdin kèm theo", async () => {
    const worker = makeWorker();
    const job = shellJob("job-stdin-3", "true");
    const result = await worker.run(job, {
      stdinText: "du lieu gia ".repeat(1000),
    });
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
  });
});
