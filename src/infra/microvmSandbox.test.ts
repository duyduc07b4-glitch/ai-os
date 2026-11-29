import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJob, type Job } from "../domain/job.js";
import type {
  SandboxBackend,
  SandboxLaunch,
  SandboxLaunchContext,
} from "../domain/ports.js";
import { AgentWorker } from "./agentWorker.js";
import { isolationNote } from "./isolation.js";
import {
  buildMicroVmRunArgs,
  buildMicroVmSpec,
  MICROVM_DEGRADED_NOTE_PREFIX,
  microVmIsolationNote,
  microVmName,
  MicroVmSandboxBackend,
  type MicroVmLaunchSpec,
} from "./microvmSandbox.js";
import { ShellWorker } from "./shellWorker.js";
import { SandboxWorkerEnvironment } from "./workerEnvironment.js";

// Mọi test ở đây KHÔNG cần KVM và KHÔNG cần runner microVM thật:
// hàm dựng đặc tả là hàm thuần, backend chạy qua bộ dò GIẢ và —
// ở nhóm trọn đường — qua một RUNNER GIẢ LẬP (script Node) mô
// phỏng đúng hợp đồng runner mà backend khai: `--version` trả
// lời lệnh dò, `run` đọc đặc tả rồi chạy việc đích ở thư mục
// chia sẻ, `kill <tên>` giết tiến trình của máy theo tên. Kiểm
// chứng tích hợp với microVM THẬT nằm ở
// microvmSandbox.integration.test.ts (tự skip khi máy không có
// runner thật + KVM).

const CONTEXT: SandboxLaunchContext = {
  workDir: "/hop/viec-1",
  jobId: "job-1",
  attempt: 0,
  memoryLimitMb: 512,
  env: { PATH: "/usr/bin:/bin", USER: "tester", HOME: "/hop/viec-1" },
};

describe("microVmName — tên máy duy nhất theo việc + lần thử", () => {
  it("id sạch giữ nguyên, hậu tố lần thử đi kèm", () => {
    expect(microVmName("job-1", 0)).toBe("ai-os-vm-job-1-a0");
    expect(microVmName("job-1", 3)).toBe("ai-os-vm-job-1-a3");
  });

  it("ký tự lạ trong id bị gột về tập an toàn cho tên máy", () => {
    expect(microVmName("job id/x:y z", 2)).toBe("ai-os-vm-job-id-x-y-z-a2");
  });
});

const BASE_SPEC: MicroVmLaunchSpec = {
  runner: "/opt/vm/fake-runner",
  kernelImagePath: "/opt/vm/vmlinux",
  rootfsPath: "/opt/vm/rootfs.ext4",
  cpus: 2,
  memoryLimitMb: 512,
  workDir: "/data/sandbox/job-1",
  env: { PATH: "/usr/bin:/bin", USER: "tester", HOME: "/data/sandbox/job-1" },
  vmName: "ai-os-vm-job-1-a0",
  commandLine: "echo hi",
};

describe("buildMicroVmSpec — dựng đặc tả máy với đủ trường an toàn", () => {
  it("dòng lệnh shell: đủ nhân/rootfs/tên, mạng TẮT ở mức đặc tả, RAM + vCPU ánh xạ từ trần, /work chia sẻ, payload nguyên vẹn", () => {
    const spec = buildMicroVmSpec(BASE_SPEC);
    expect(spec.version).toBe(1);
    expect(spec.name).toBe("ai-os-vm-job-1-a0");
    expect(spec.kernelImagePath).toBe("/opt/vm/vmlinux");
    expect(spec.rootfsPath).toBe("/opt/vm/rootfs.ext4");
    // Mặc định KHÔNG khai thiết bị mạng nào cho máy:
    expect(spec.network).toEqual({ enabled: false });
    // Trần thành tài nguyên THẬT của máy:
    expect(spec.memorySizeMb).toBe(512);
    expect(spec.vcpuCount).toBe(2);
    expect(spec.sharedDir).toEqual({
      hostPath: "/data/sandbox/job-1",
      guestPath: "/work",
    });
    expect(spec.home).toBe("/work");
    expect(spec.payload).toEqual({
      type: "commandLine",
      commandLine: "echo hi",
    });
  });

  it("argv agent: argv nguyên vẹn từng phần tử trong đặc tả (tham số có khoảng trắng không bị tách)", () => {
    const spec = buildMicroVmSpec({
      ...BASE_SPEC,
      commandLine: undefined,
      argv: ["my-agent", "--prompt", "hai từ cách nhau"],
    });
    expect(spec.payload).toEqual({
      type: "argv",
      argv: ["my-agent", "--prompt", "hai từ cách nhau"],
    });
  });

  it("không trần bộ nhớ / không vCPU: khai null (runner tự quyết), không bịa số", () => {
    const spec = buildMicroVmSpec({
      ...BASE_SPEC,
      memoryLimitMb: 0,
      cpus: 0,
    });
    expect(spec.memorySizeMb).toBeNull();
    expect(spec.vcpuCount).toBeNull();
  });

  it("env: đặc tả chỉ mang TÊN biến (sắp xếp, bỏ HOME), giá trị bí mật KHÔNG xuất hiện trong đặc tả đã tuần tự hoá", () => {
    const spec = buildMicroVmSpec({
      ...BASE_SPEC,
      env: {
        USER: "tester",
        AIOS_AGENT_API_KEY: "gia-tri-khoa-that",
        PATH: "/usr/bin:/bin",
        HOME: "/data/sandbox/job-1",
      },
    });
    expect(spec.envNames).toEqual(["AIOS_AGENT_API_KEY", "PATH", "USER"]);
    const serialized = JSON.stringify(spec);
    expect(serialized).not.toContain("gia-tri-khoa-that");
    expect(serialized).not.toContain("tester");
  });

  it("networkAllowed: đặc tả khai enabled=true (ngoại lệ duy nhất cho việc agent)", () => {
    const spec = buildMicroVmSpec({ ...BASE_SPEC, networkAllowed: true });
    expect(spec.network).toEqual({ enabled: true });
  });
});

describe("buildMicroVmRunArgs + microVmIsolationNote", () => {
  it("lệnh run: run --name <tên> --spec <file> theo đúng hợp đồng runner", () => {
    expect(buildMicroVmRunArgs("ai-os-vm-job-1-a0", "/data/vm-specs/x.json"))
      .toEqual(["run", "--name", "ai-os-vm-job-1-a0", "--spec", "/data/vm-specs/x.json"]);
  });

  it("ghi chú mặc định: nói nhân riêng, mạng tắt ở mức đặc tả, trần thật nào đang khai", () => {
    const note = microVmIsolationNote({
      runner: "/opt/vm/fake-runner",
      rootfsPath: "/opt/vm/rootfs.ext4",
      cpus: 2,
      memoryLimitMb: 512,
    });
    expect(note).toContain("microVM dùng-một-lần");
    expect(note).toContain("nhân riêng");
    expect(note).toContain("mạng tắt — đặc tả không khai thiết bị mạng nào");
    expect(note).toContain("RAM 512MB");
    expect(note).toContain("2 vCPU");
    expect(note).toContain("/work");
  });

  it("ghi chú với networkAllowed: câu mạng nói MẠNG BẬT theo cấu hình chủ, không nói mạng tắt", () => {
    const note = microVmIsolationNote({
      runner: "/opt/vm/fake-runner",
      rootfsPath: "/opt/vm/rootfs.ext4",
      cpus: 1,
      memoryLimitMb: 512,
      networkAllowed: true,
    });
    expect(note).toContain("MẠNG BẬT theo cấu hình chủ (agentAllowNetwork=true)");
    expect(note).not.toContain("mạng tắt");
  });

  it("ghi chú không trần: nói rõ không đặt trần thay vì kể trần không có", () => {
    const note = microVmIsolationNote({
      runner: "/opt/vm/fake-runner",
      rootfsPath: "/opt/vm/rootfs.ext4",
      cpus: 0,
      memoryLimitMb: 0,
    });
    expect(note).toContain("không đặt trần bộ nhớ/CPU");
    expect(note).not.toContain("RAM");
  });
});

/** Backend dự phòng giả: ghi lại lời gọi, trả một lần chạy namespace cố định. */
function fakeFallbackBackend() {
  const calls: { kind: string; input: string }[] = [];
  const backend: SandboxBackend = {
    kind: "namespaces",
    async prepareCommandLine(commandLine: string): Promise<SandboxLaunch> {
      calls.push({ kind: "commandLine", input: commandLine });
      return {
        file: "sh",
        args: ["-c", commandLine],
        level: "namespaces",
        note: isolationNote("namespaces"),
        killSignal: "SIGKILL",
        forceKill: null,
        sampleProcessTree: true,
      };
    },
    async prepareArgv(argv: readonly string[]): Promise<SandboxLaunch> {
      calls.push({ kind: "argv", input: argv.join(" ") });
      return {
        file: argv[0] ?? "sh",
        args: argv.slice(1),
        level: "namespaces",
        note: isolationNote("namespaces"),
        killSignal: "SIGKILL",
        forceKill: null,
        sampleProcessTree: true,
      };
    },
  };
  return { backend, calls };
}

describe("MicroVmSandboxBackend — hình dạng lần chạy, file đặc tả và kỷ luật hạ cấp", () => {
  let root: string;
  let specDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ai-os-microvm-unit-"));
    specDir = join(root, "vm-specs");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function microVmBackend(
    overrides: Partial<{
      runner: string;
      kernelImagePath: string;
      rootfsPath: string;
      probe: () => Promise<boolean>;
    }> = {},
  ): MicroVmSandboxBackend {
    const { backend: fallback } = fakeFallbackBackend();
    return new MicroVmSandboxBackend({
      runner: overrides.runner ?? "/opt/vm/fake-runner",
      kernelImagePath: overrides.kernelImagePath ?? "/opt/vm/vmlinux",
      rootfsPath: overrides.rootfsPath ?? "/opt/vm/rootfs.ext4",
      cpus: 2,
      specDir,
      fallback,
      probe: overrides.probe ?? (async () => true),
    });
  }

  it("runner khả dụng: lần chạy là lệnh runner run, mức microvm, forceKill diệt máy theo tên, không lấy mẫu cây tiến trình, đặc tả ghi ra file khớp hàm dựng thuần", async () => {
    const backend = microVmBackend();
    const launch = await backend.prepareCommandLine("echo hi", CONTEXT);
    expect(backend.kind).toBe("microvm");
    expect(launch.file).toBe("/opt/vm/fake-runner");
    expect(launch.args).toEqual([
      "run",
      "--name",
      "ai-os-vm-job-1-a0",
      "--spec",
      join(specDir, "ai-os-vm-job-1-a0.json"),
    ]);
    expect(launch.level).toBe("microvm");
    expect(launch.killSignal).toBe("SIGKILL");
    expect(launch.sampleProcessTree).toBe(false);
    expect(launch.forceKill).toEqual([
      { file: "/opt/vm/fake-runner", args: ["kill", "ai-os-vm-job-1-a0"] },
    ]);
    expect(launch.note).toContain("microVM dùng-một-lần");
    expect(launch.note).toContain("mạng tắt");

    const onDisk = JSON.parse(
      await readFile(join(specDir, "ai-os-vm-job-1-a0.json"), "utf8"),
    ) as unknown;
    expect(onDisk).toEqual(
      buildMicroVmSpec({
        runner: "/opt/vm/fake-runner",
        kernelImagePath: "/opt/vm/vmlinux",
        rootfsPath: "/opt/vm/rootfs.ext4",
        cpus: 2,
        memoryLimitMb: CONTEXT.memoryLimitMb,
        workDir: CONTEXT.workDir,
        env: CONTEXT.env,
        vmName: "ai-os-vm-job-1-a0",
        commandLine: "echo hi",
        networkAllowed: false,
      }),
    );
  });

  it("bối cảnh allowNetwork=true: đặc tả trên đĩa khai mạng enabled, ghi chú MẠNG BẬT", async () => {
    const backend = microVmBackend();
    const launch = await backend.prepareArgv(["my-agent"], {
      ...CONTEXT,
      allowNetwork: true,
    });
    expect(launch.note).toContain("MẠNG BẬT theo cấu hình chủ");
    const onDisk = JSON.parse(
      await readFile(join(specDir, "ai-os-vm-job-1-a0.json"), "utf8"),
    ) as { network: { enabled: boolean }; payload: unknown };
    expect(onDisk.network).toEqual({ enabled: true });
    expect(onDisk.payload).toEqual({ type: "argv", argv: ["my-agent"] });
  });

  it("runner KHÔNG khả dụng (dò false): hạ xuống backend dự phòng, mức là mức thật đã hạ, ghi chú mở đầu bằng cảnh báo nổi bật, KHÔNG ghi đặc tả nào", async () => {
    const { backend: fallback, calls } = fakeFallbackBackend();
    const backend = new MicroVmSandboxBackend({
      runner: "/opt/vm/fake-runner",
      kernelImagePath: "/opt/vm/vmlinux",
      rootfsPath: "/opt/vm/rootfs.ext4",
      cpus: 1,
      specDir,
      fallback,
      probe: async () => false,
    });
    const launch = await backend.prepareCommandLine("echo hi", CONTEXT);
    expect(calls).toEqual([{ kind: "commandLine", input: "echo hi" }]);
    expect(launch.level).toBe("namespaces");
    expect(launch.note.startsWith(MICROVM_DEGRADED_NOTE_PREFIX)).toBe(true);
    expect(launch.note).toContain(isolationNote("namespaces"));
    expect(launch.forceKill).toBeNull();
    expect(launch.sampleProcessTree).toBe(true);
    await expect(
      readFile(join(specDir, "ai-os-vm-job-1-a0.json"), "utf8"),
    ).rejects.toThrow();
  });

  it("chưa cấu hình (runner rỗng): không khả dụng NGAY cả khi bộ dò sẽ nói true — hạ cấp thay vì chạy trần", async () => {
    let probes = 0;
    const { backend: fallback } = fakeFallbackBackend();
    const backend = new MicroVmSandboxBackend({
      runner: "",
      kernelImagePath: "/opt/vm/vmlinux",
      rootfsPath: "/opt/vm/rootfs.ext4",
      cpus: 1,
      specDir,
      fallback,
      probe: async () => {
        probes += 1;
        return true;
      },
    });
    const launch = await backend.prepareCommandLine("echo hi", CONTEXT);
    expect(launch.level).toBe("namespaces");
    expect(launch.note.startsWith(MICROVM_DEGRADED_NOTE_PREFIX)).toBe(true);
    expect(probes).toBe(0);
  });

  it("thiếu kernel hoặc rootfs trong cấu hình: cũng không khả dụng, hạ cấp", async () => {
    const noKernel = microVmBackend({ kernelImagePath: "" });
    const launchA = await noKernel.prepareCommandLine("echo hi", CONTEXT);
    expect(launchA.level).toBe("namespaces");
    const noRootfs = microVmBackend({ rootfsPath: "" });
    const launchB = await noRootfs.prepareCommandLine("echo hi", CONTEXT);
    expect(launchB.level).toBe("namespaces");
  });

  it("bộ dò ném lỗi: coi như không khả dụng, hạ cấp thay vì làm hỏng lần chạy", async () => {
    const backend = microVmBackend({
      probe: async () => {
        throw new Error("dò hỏng");
      },
    });
    const launch = await backend.prepareCommandLine("echo hi", CONTEXT);
    expect(launch.level).toBe("namespaces");
    expect(launch.note.startsWith(MICROVM_DEGRADED_NOTE_PREFIX)).toBe(true);
  });

  it("kết quả dò được nhớ: hai lần dựng chỉ dò đúng một lần", async () => {
    let probes = 0;
    const backend = microVmBackend({
      probe: async () => {
        probes += 1;
        return true;
      },
    });
    await backend.prepareCommandLine("echo a", CONTEXT);
    await backend.prepareArgv(["cat"], CONTEXT);
    expect(probes).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Trọn đường qua worker với RUNNER GIẢ LẬP. Script giả mô phỏng
// runner thật ở đúng các điểm worker + backend dựa vào: trả lời
// `--version`; `run` đọc file đặc tả, chạy việc đích (dòng lệnh
// qua sh -c, argv trực tiếp) tại thư mục chia sẻ hostPath, ghi
// pid theo tên máy, chuyển tiếp stdin/stdout/stderr + mã thoát;
// `kill <tên>` giết nhóm tiến trình của máy theo pid đã ghi. Mọi
// lời gọi được ghi nhật ký JSON theo dòng để test đối chiếu.
// ---------------------------------------------------------------------------

function fakeRunnerScript(logPath: string, stateDir: string): string {
  return `#!/usr/bin/env node
const { appendFileSync, writeFileSync, readFileSync, existsSync } = require("node:fs");
const { spawn } = require("node:child_process");
const LOG = ${JSON.stringify(logPath)};
const STATE = ${JSON.stringify(stateDir)};
const args = process.argv.slice(2);
appendFileSync(LOG, JSON.stringify(args) + "\\n");
if (args[0] === "--version") {
  console.log("fake-vm-runner 0.0.0");
  process.exit(0);
}
if (args[0] === "kill") {
  const name = args[1];
  const pidFile = STATE + "/" + name + ".pid";
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, "utf8"));
    // Việc trong "máy" chạy ở nhóm tiến trình riêng (detached
    // khi run) — giết cả nhóm như kill huỷ cả máy.
    try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
  }
  process.exit(0);
}
if (args[0] === "run") {
  const name = args[args.indexOf("--name") + 1];
  const specPath = args[args.indexOf("--spec") + 1];
  const spec = JSON.parse(readFileSync(specPath, "utf8"));
  const command = spec.payload.type === "commandLine"
    ? ["sh", "-c", spec.payload.commandLine]
    : spec.payload.argv;
  const child = spawn(command[0], command.slice(1), {
    cwd: spec.sharedDir.hostPath,
    stdio: "inherit",
    detached: true,
    env: process.env,
  });
  writeFileSync(STATE + "/" + name + ".pid", String(child.pid));
  child.on("error", () => process.exit(127));
  child.on("close", (code, signal) => {
    if (signal) process.exit(1);
    else process.exit(code === null ? 1 : code);
  });
} else {
  process.exit(2);
}
`;
}

function shellJob(id: string, commandLine: string): Job {
  return createJob({
    id,
    title: "Việc shell",
    kind: "shell",
    commandLine,
    cost: 1,
    createdAt: "2026-11-28T00:00:00.000Z",
  });
}

function agentJob(id: string, prompt: string): Job {
  return createJob({
    id,
    title: "Việc agent",
    kind: "agent",
    commandLine: prompt,
    cost: 1,
    createdAt: "2026-11-28T00:00:00.000Z",
  });
}

describe("trọn đường worker ↔ backend microVM qua runner giả lập", () => {
  let root: string;
  let fakeBin: string;
  let runnerPath: string;
  let logPath: string;
  let specDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ai-os-fake-microvm-"));
    fakeBin = join(root, "bin");
    const stateDir = join(root, "state");
    logPath = join(root, "runner-calls.log");
    specDir = join(root, "vm-specs");
    await mkdir(stateDir, { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    runnerPath = join(fakeBin, "fake-vm-runner");
    await writeFile(runnerPath, fakeRunnerScript(logPath, stateDir));
    await chmod(runnerPath, 0o755);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function microVmBackend(): MicroVmSandboxBackend {
    // Dự phòng namespace qua bộ bọc giả tối giản: nhóm này chỉ đi
    // đường runner khả dụng (bộ dò THẬT trả lời qua --version của
    // runner giả), đường hạ cấp đã kiểm ở nhóm trên.
    const fallback: SandboxBackend = {
      kind: "namespaces",
      async prepareCommandLine(): Promise<SandboxLaunch> {
        throw new Error("không được hạ cấp trong nhóm test này");
      },
      async prepareArgv(): Promise<SandboxLaunch> {
        throw new Error("không được hạ cấp trong nhóm test này");
      },
    };
    return new MicroVmSandboxBackend({
      runner: runnerPath,
      kernelImagePath: join(root, "vmlinux"),
      rootfsPath: join(root, "rootfs.ext4"),
      cpus: 1,
      specDir,
      fallback,
    });
  }

  function environment(): SandboxWorkerEnvironment {
    return new SandboxWorkerEnvironment(join(root, "sandbox"), {
      PATH: "/usr/bin:/bin",
      USER: "tester",
    });
  }

  async function runnerCalls(): Promise<string[][]> {
    const text = await readFile(logPath, "utf8").catch(() => "");
    return text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as string[]);
  }

  it("việc shell chạy trong 'máy': đầu ra thật, mức microvm trong kết quả, lệnh run đúng hợp đồng + đặc tả trên đĩa có mạng tắt", async () => {
    const worker = new ShellWorker(5000, {
      environment: environment(),
      memoryLimitMb: 512,
      backend: microVmBackend(),
    });
    const result = await worker.run(shellJob("job-echo", "echo hello-microvm"));
    expect(result.ok).toBe(true);
    expect(result.output).toContain("hello-microvm");
    expect(result.isolation?.level).toBe("microvm");
    expect(result.isolation?.note).toContain("microVM dùng-một-lần");
    // Sổ công sức: thời lượng có thật, CPU/bộ nhớ để null (runner không đại diện cho việc):
    expect(result.metrics?.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.metrics?.cpuMs).toBeNull();
    expect(result.metrics?.peakMemoryBytes).toBeNull();

    const calls = await runnerCalls();
    const run = calls.find((c) => c[0] === "run");
    expect(run).toBeDefined();
    expect(run?.[run.indexOf("--name") + 1]).toBe("ai-os-vm-job-echo-a0");
    // Việc kết thúc bình thường: KHÔNG có lệnh kill máy nào:
    expect(calls.some((c) => c[0] === "kill")).toBe(false);

    const spec = JSON.parse(
      await readFile(join(specDir, "ai-os-vm-job-echo-a0.json"), "utf8"),
    ) as { network: { enabled: boolean }; memorySizeMb: number | null };
    expect(spec.network).toEqual({ enabled: false });
    expect(spec.memorySizeMb).toBe(512);
  });

  it("mã thoát của việc trong máy đi qua nguyên vẹn (exit 3 → failed, exitCode 3)", async () => {
    const worker = new ShellWorker(5000, {
      environment: environment(),
      memoryLimitMb: 512,
      backend: microVmBackend(),
    });
    const result = await worker.run(shellJob("job-exit", "exit 3"));
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(3);
    expect(result.isolation?.level).toBe("microvm");
  });

  it("quá trần thời gian: máy bị diệt THEO TÊN bằng lệnh kill của runner, tiến trình trong máy chết thật", async () => {
    const worker = new ShellWorker(300, {
      environment: environment(),
      memoryLimitMb: 512,
      backend: microVmBackend(),
    });
    const started = Date.now();
    const result = await worker.run(shellJob("job-sleep", "sleep 30"));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.isolation?.level).toBe("microvm");

    const calls = await runnerCalls();
    const kill = calls.find((c) => c[0] === "kill");
    expect(kill?.[kill.length - 1]).toBe("ai-os-vm-job-sleep-a0");
    // Tiến trình trong "máy" (pid runner giả ghi khi run) đã chết:
    const pid = Number(
      await readFile(
        join(root, "state", "ai-os-vm-job-sleep-a0.pid"),
        "utf8",
      ),
    );
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("việc agent: prompt truyền qua stdin của runner vào máy, đầu ra của agent đi ra nguyên vẹn", async () => {
    const worker = new AgentWorker(
      { command: "cat", args: [] },
      5000,
      {
        environment: environment(),
        memoryLimitMb: 512,
        backend: microVmBackend(),
      },
    );
    const result = await worker.run(agentJob("job-agent", "xin chào máy ảo"));
    expect(result.ok).toBe(true);
    expect(result.output).toContain("xin chào máy ảo");
    expect(result.isolation?.level).toBe("microvm");
    const spec = JSON.parse(
      await readFile(join(specDir, "ai-os-vm-job-agent-a0.json"), "utf8"),
    ) as { payload: unknown };
    expect(spec.payload).toEqual({ type: "argv", argv: ["cat"] });
  });
});
