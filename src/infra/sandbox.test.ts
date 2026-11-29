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
import {
  isolationNote,
  type IsolatedLaunch,
  type JobIsolator,
} from "./isolation.js";
import {
  buildDockerArgs,
  DockerSandboxBackend,
  dockerContainerName,
  dockerIsolationNote,
  DOCKER_DEGRADED_NOTE_PREFIX,
  killSignalForLevel,
  NamespaceSandboxBackend,
  wrapArgvWithMemoryLimit,
  wrapCommandLineWithMemoryLimit,
  type DockerLaunchSpec,
} from "./sandbox.js";
import { ShellWorker } from "./shellWorker.js";
import { SandboxWorkerEnvironment } from "./workerEnvironment.js";

// Mọi test ở đây KHÔNG cần Docker thật và KHÔNG cần unshare thật:
// backend namespace chạy qua bộ bọc GIẢ (JobIsolator tiêm vào),
// backend Docker chạy qua bộ dò GIẢ và — ở nhóm trọn đường — qua
// một CLI `docker` GIẢ LẬP (script Node đặt trên PATH) mô phỏng
// đúng hành vi cần kiểm chứng của docker thật: `run` chạy lệnh
// đích ở thư mục được gắn, `kill` giết tiến trình của hộp theo
// tên. Kiểm chứng tích hợp với Docker THẬT nằm ở
// sandbox.integration.test.ts (tự skip khi máy không có Docker).

const CONTEXT: SandboxLaunchContext = {
  workDir: "/hop/viec-1",
  jobId: "job-1",
  attempt: 0,
  memoryLimitMb: 512,
  env: { PATH: "/usr/bin:/bin", USER: "tester", HOME: "/hop/viec-1" },
};

/** Bộ bọc giả: ghi lại đầu vào, trả lệnh khởi chạy `sh -c` ở mức chỉ định. */
function fakeIsolator(level: IsolatedLaunch["level"]) {
  const seen: { commandLines: string[]; argvs: string[][] } = {
    commandLines: [],
    argvs: [],
  };
  const isolator: JobIsolator = {
    async wrap(commandLine: string): Promise<IsolatedLaunch> {
      seen.commandLines.push(commandLine);
      return {
        file: "sh",
        args: ["-c", commandLine],
        level,
        note: isolationNote(level),
      };
    },
    async wrapArgv(argv: readonly string[]): Promise<IsolatedLaunch> {
      seen.argvs.push([...argv]);
      return {
        file: argv[0] ?? "sh",
        args: argv.slice(1),
        level,
        note: isolationNote(level),
      };
    },
  };
  return { isolator, seen };
}

describe("killSignalForLevel + bọc trần bộ nhớ — kỷ luật của hợp đồng backend", () => {
  it("mức sau lớp bọc (jail/jail+pid/namespaces/network/docker/microvm) giết SIGKILL, mức trực tiếp SIGTERM", () => {
    expect(killSignalForLevel("jail")).toBe("SIGKILL");
    expect(killSignalForLevel("jail+pid")).toBe("SIGKILL");
    expect(killSignalForLevel("namespaces")).toBe("SIGKILL");
    expect(killSignalForLevel("network")).toBe("SIGKILL");
    expect(killSignalForLevel("docker")).toBe("SIGKILL");
    expect(killSignalForLevel("microvm")).toBe("SIGKILL");
    expect(killSignalForLevel("none")).toBe("SIGTERM");
    expect(killSignalForLevel("off")).toBe("SIGTERM");
  });

  it("dòng lệnh: có trần thì tiền tố ulimit -v theo KB, không trần thì nguyên vẹn", () => {
    expect(wrapCommandLineWithMemoryLimit("echo hi", 512)).toBe(
      "ulimit -v 524288; echo hi",
    );
    expect(wrapCommandLineWithMemoryLimit("echo hi", 0)).toBe("echo hi");
    expect(wrapCommandLineWithMemoryLimit("echo hi", -5)).toBe("echo hi");
  });

  it("argv: có trần thì vỏ sh + ulimit + exec với argv nguyên vẹn sau $@, không trần thì nguyên vẹn", () => {
    expect(wrapArgvWithMemoryLimit(["my-agent", "--flag", "a b"], 512)).toEqual(
      [
        "sh",
        "-c",
        'ulimit -v 524288; exec "$@"',
        "ai-os-agent",
        "my-agent",
        "--flag",
        "a b",
      ],
    );
    expect(wrapArgvWithMemoryLimit(["my-agent"], 0)).toEqual(["my-agent"]);
    expect(() => wrapArgvWithMemoryLimit([], 512)).toThrow(/argv rỗng/);
  });
});

describe("NamespaceSandboxBackend — bọc tầng namespace, không đổi hành vi", () => {
  it("dòng lệnh: backend tự nhúng ulimit TRƯỚC khi bộ bọc bọc namespace, mức/ghi chú/killSignal theo bộ bọc", async () => {
    const { isolator, seen } = fakeIsolator("namespaces");
    const backend = new NamespaceSandboxBackend(isolator);
    const launch = await backend.prepareCommandLine("echo hi", CONTEXT);
    // Bộ bọc nhận dòng lệnh ĐÃ có ulimit — ulimit nằm bên trong namespace như cũ:
    expect(seen.commandLines).toEqual(["ulimit -v 524288; echo hi"]);
    expect(launch.level).toBe("namespaces");
    expect(launch.note).toBe(isolationNote("namespaces"));
    expect(launch.killSignal).toBe("SIGKILL");
    expect(launch.forceKill).toBeNull();
    expect(launch.sampleProcessTree).toBe(true);
    expect(backend.kind).toBe("namespaces");
  });

  it("argv: vỏ ulimit+exec được backend dựng, mức none thì killSignal SIGTERM", async () => {
    const { isolator, seen } = fakeIsolator("none");
    const backend = new NamespaceSandboxBackend(isolator);
    const launch = await backend.prepareArgv(["agent-x", "run"], CONTEXT);
    expect(seen.argvs[0]?.slice(0, 4)).toEqual([
      "sh",
      "-c",
      'ulimit -v 524288; exec "$@"',
      "ai-os-agent",
    ]);
    expect(seen.argvs[0]?.slice(4)).toEqual(["agent-x", "run"]);
    expect(launch.killSignal).toBe("SIGTERM");
  });

  it("không trần bộ nhớ (0): dòng lệnh và argv đi qua nguyên vẹn", async () => {
    const { isolator, seen } = fakeIsolator("jail");
    const backend = new NamespaceSandboxBackend(isolator);
    await backend.prepareCommandLine("echo hi", {
      ...CONTEXT,
      memoryLimitMb: 0,
    });
    await backend.prepareArgv(["agent-x"], { ...CONTEXT, memoryLimitMb: 0 });
    expect(seen.commandLines).toEqual(["echo hi"]);
    expect(seen.argvs).toEqual([["agent-x"]]);
  });
});

describe("dockerContainerName — tên hộp duy nhất theo việc + lần thử", () => {
  it("id sạch giữ nguyên, hậu tố lần thử đi kèm", () => {
    expect(dockerContainerName("job-1", 0)).toBe("ai-os-job-1-a0");
    expect(dockerContainerName("job-1", 3)).toBe("ai-os-job-1-a3");
  });

  it("ký tự lạ trong id bị gột về tập Docker cho phép", () => {
    expect(dockerContainerName("job id/x:y z", 2)).toBe(
      "ai-os-job-id-x-y-z-a2",
    );
  });
});

const BASE_SPEC: DockerLaunchSpec = {
  image: "alpine:latest",
  cpus: 1,
  memoryLimitMb: 512,
  workDir: "/data/sandbox/job-1",
  env: { PATH: "/usr/bin:/bin", USER: "tester", HOME: "/data/sandbox/job-1" },
  user: { uid: 1000, gid: 1000 },
  containerName: "ai-os-job-1-a0",
  commandLine: "echo hi",
};

describe("buildDockerArgs — dựng lệnh docker run với đủ cờ an toàn", () => {
  it("dòng lệnh shell: đủ --rm, -i, tên hộp, mạng none, trần cgroup, --user, gắn /work, env đã gột, đích sh -c", () => {
    const args = buildDockerArgs(BASE_SPEC);
    expect(args.slice(0, 7)).toEqual([
      "run",
      "--rm",
      "-i",
      "--name",
      "ai-os-job-1-a0",
      "--network",
      "none",
    ]);
    expect(args).toContain("--memory");
    expect(args[args.indexOf("--memory") + 1]).toBe("512m");
    // memory-swap khoá bằng đúng trần — hộp không đổi bộ nhớ ra swap ngoài trần:
    expect(args[args.indexOf("--memory-swap") + 1]).toBe("512m");
    expect(args[args.indexOf("--cpus") + 1]).toBe("1");
    expect(args[args.indexOf("--user") + 1]).toBe("1000:1000");
    expect(args[args.indexOf("-v") + 1]).toBe("/data/sandbox/job-1:/work");
    expect(args[args.indexOf("--workdir") + 1]).toBe("/work");
    // HOME bị ép về /work (đúng một lần), các biến đã gột khác đi qua:
    const homePairs = args.filter((a) => a === "HOME=/work");
    expect(homePairs).toHaveLength(1);
    expect(args).toContain("USER=tester");
    expect(args).toContain("PATH=/usr/bin:/bin");
    expect(args).not.toContain("HOME=/data/sandbox/job-1");
    // Ảnh rồi tới đích sh -c nguyên vẹn ở cuối:
    const imageIdx = args.indexOf("alpine:latest");
    expect(args.slice(imageIdx + 1)).toEqual(["sh", "-c", "echo hi"]);
  });

  it("argv agent: argv nguyên vẹn từng phần tử sau tên ảnh (tham số có khoảng trắng không bị tách)", () => {
    const args = buildDockerArgs({
      ...BASE_SPEC,
      commandLine: undefined,
      argv: ["my-agent", "--prompt", "hai từ cách nhau"],
    });
    const imageIdx = args.indexOf("alpine:latest");
    expect(args.slice(imageIdx + 1)).toEqual([
      "my-agent",
      "--prompt",
      "hai từ cách nhau",
    ]);
  });

  it("không trần bộ nhớ / không trần CPU / không uid: các cờ tương ứng vắng mặt", () => {
    const args = buildDockerArgs({
      ...BASE_SPEC,
      memoryLimitMb: 0,
      cpus: 0,
      user: null,
    });
    expect(args).not.toContain("--memory");
    expect(args).not.toContain("--memory-swap");
    expect(args).not.toContain("--cpus");
    expect(args).not.toContain("--user");
    // Các cờ an toàn cốt lõi vẫn còn:
    expect(args).toContain("--network");
    expect(args).toContain("--rm");
  });
});

/** Backend dự phòng giả: ghi lại lời gọi, trả một lần chạy namespace cố định. */
function fakeFallbackBackend() {
  const calls: { kind: string; input: string }[] = [];
  const backend: SandboxBackend = {
    kind: "namespaces",
    async prepareCommandLine(
      commandLine: string,
    ): Promise<SandboxLaunch> {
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

describe("DockerSandboxBackend — hình dạng lần chạy và kỷ luật hạ cấp", () => {
  it("docker khả dụng: lần chạy là docker run, mức docker, forceKill giết hộp theo tên, không lấy mẫu cây tiến trình", async () => {
    const { backend: fallback } = fakeFallbackBackend();
    const backend = new DockerSandboxBackend({
      image: "alpine:latest",
      cpus: 2,
      fallback,
      probe: async () => true,
      user: () => ({ uid: 1000, gid: 1000 }),
    });
    const launch = await backend.prepareCommandLine("echo hi", CONTEXT);
    expect(backend.kind).toBe("docker");
    expect(launch.file).toBe("docker");
    expect(launch.level).toBe("docker");
    expect(launch.killSignal).toBe("SIGKILL");
    expect(launch.sampleProcessTree).toBe(false);
    expect(launch.forceKill).toEqual([
      { file: "docker", args: ["kill", "ai-os-job-1-a0"] },
      { file: "docker", args: ["rm", "-f", "ai-os-job-1-a0"] },
    ]);
    expect(launch.note).toContain("alpine:latest");
    expect(launch.note).toContain("--network none");
    expect(launch.note).toContain("cgroup");
    expect(launch.args).toContain("--cpus");
    expect(launch.args[launch.args.indexOf("--cpus") + 1]).toBe("2");
  });

  it("docker KHÔNG khả dụng: hạ xuống backend dự phòng, mức là mức thật đã hạ, ghi chú mở đầu bằng cảnh báo nổi bật", async () => {
    const { backend: fallback, calls } = fakeFallbackBackend();
    const backend = new DockerSandboxBackend({
      image: "alpine:latest",
      cpus: 1,
      fallback,
      probe: async () => false,
      user: () => ({ uid: 1000, gid: 1000 }),
    });
    const launch = await backend.prepareCommandLine("echo hi", CONTEXT);
    expect(calls).toEqual([{ kind: "commandLine", input: "echo hi" }]);
    expect(launch.level).toBe("namespaces");
    expect(launch.note.startsWith(DOCKER_DEGRADED_NOTE_PREFIX)).toBe(true);
    expect(launch.note).toContain(isolationNote("namespaces"));
    // Lần chạy đã hạ vẫn giữ kỷ luật của backend dự phòng:
    expect(launch.forceKill).toBeNull();
    expect(launch.sampleProcessTree).toBe(true);
  });

  it("kết quả dò được nhớ: hai lần dựng chỉ dò đúng một lần", async () => {
    let probes = 0;
    const { backend: fallback } = fakeFallbackBackend();
    const backend = new DockerSandboxBackend({
      image: "alpine:latest",
      cpus: 1,
      fallback,
      probe: async () => {
        probes += 1;
        return true;
      },
      user: () => null,
    });
    await backend.prepareCommandLine("echo a", CONTEXT);
    await backend.prepareArgv(["cat"], CONTEXT);
    expect(probes).toBe(1);
  });

  it("bộ dò ném lỗi: coi như không khả dụng, hạ cấp thay vì làm hỏng lần chạy", async () => {
    const { backend: fallback } = fakeFallbackBackend();
    const backend = new DockerSandboxBackend({
      image: "alpine:latest",
      cpus: 1,
      fallback,
      probe: async () => {
        throw new Error("dò hỏng");
      },
      user: () => null,
    });
    const launch = await backend.prepareCommandLine("echo hi", CONTEXT);
    expect(launch.level).toBe("namespaces");
    expect(launch.note.startsWith(DOCKER_DEGRADED_NOTE_PREFIX)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Trọn đường qua worker với CLI `docker` GIẢ LẬP trên PATH.
// Script giả mô phỏng docker thật ở đúng các điểm worker dựa vào:
// `run` chạy lệnh đích (sau tên ảnh) tại thư mục chủ của -v và
// chuyển tiếp stdin/stdout/stderr + mã thoát; `kill <tên>` giết
// tiến trình của hộp theo pid đã ghi khi run; mọi lời gọi được ghi
// nhật ký JSON theo dòng để test đối chiếu cờ và tên hộp.
// ---------------------------------------------------------------------------

function fakeDockerScript(logPath: string, stateDir: string): string {
  return `#!/usr/bin/env node
const { appendFileSync, writeFileSync, readFileSync, existsSync } = require("node:fs");
const { spawn } = require("node:child_process");
const LOG = ${JSON.stringify(logPath)};
const STATE = ${JSON.stringify(stateDir)};
const args = process.argv.slice(2);
appendFileSync(LOG, JSON.stringify(args) + "\\n");
const cmd = args[0];
if (cmd === "info" || cmd === "version") {
  console.log("fake-docker");
  process.exit(0);
}
if (cmd === "kill" || cmd === "rm") {
  const name = args[args.length - 1];
  if (cmd === "kill") {
    const pidFile = STATE + "/" + name + ".pid";
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      // Việc trong hộp chạy ở nhóm tiến trình riêng (detached khi
      // run) — giết cả nhóm như docker kill giết cả container.
      try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
    }
  }
  process.exit(0);
}
if (cmd === "run") {
  const VALUE_FLAGS = new Set(["--name", "--network", "--memory", "--memory-swap", "--cpus", "--user", "-v", "--workdir", "-e"]);
  let i = 1;
  let hostDir = process.cwd();
  let name = "";
  while (i < args.length) {
    const a = args[i];
    if (a === "--rm" || a === "-i") { i += 1; continue; }
    if (VALUE_FLAGS.has(a)) {
      const v = args[i + 1];
      if (a === "-v") hostDir = v.split(":")[0];
      if (a === "--name") name = v;
      i += 2;
      continue;
    }
    break;
  }
  const command = args.slice(i + 1);
  const child = spawn(command[0], command.slice(1), { cwd: hostDir, stdio: "inherit", detached: true });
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

describe("trọn đường worker ↔ backend Docker qua CLI docker giả lập", () => {
  let root: string;
  let fakeBin: string;
  let logPath: string;
  let savedPath: string | undefined;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ai-os-fake-docker-"));
    fakeBin = join(root, "bin");
    const stateDir = join(root, "state");
    logPath = join(root, "docker-calls.log");
    await mkdir(stateDir, { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await writeFile(
      join(fakeBin, "docker"),
      fakeDockerScript(logPath, stateDir),
    );
    await chmod(join(fakeBin, "docker"), 0o755);
    // Worker spawn CLI docker bằng env đã gột (PATH chứa fakeBin),
    // nhưng dãy forceKill chạy bằng env của TIẾN TRÌNH ai-os — test
    // tiến trình này — nên PATH của tiến trình test cũng phải chứa
    // fakeBin trong lúc test chạy.
    savedPath = process.env.PATH;
    process.env.PATH = `${fakeBin}:${savedPath ?? ""}`;
  });

  afterEach(async () => {
    if (savedPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = savedPath;
    }
    await rm(root, { recursive: true, force: true });
  });

  function dockerBackend(): DockerSandboxBackend {
    const { isolator } = fakeIsolator("namespaces");
    return new DockerSandboxBackend({
      image: "fake-image:latest",
      cpus: 1,
      fallback: new NamespaceSandboxBackend(isolator),
      probe: async () => true,
      user: () => ({ uid: 1000, gid: 1000 }),
    });
  }

  function environment(): SandboxWorkerEnvironment {
    return new SandboxWorkerEnvironment(join(root, "sandbox"), {
      PATH: `${fakeBin}:/usr/bin:/bin`,
      USER: "tester",
    });
  }

  async function dockerCalls(): Promise<string[][]> {
    const text = await readFile(logPath, "utf8").catch(() => "");
    return text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as string[]);
  }

  it("việc shell chạy trong 'hộp': đầu ra thật, mức docker trong kết quả, lệnh run đủ cờ an toàn + tên hộp theo việc", async () => {
    const worker = new ShellWorker(5000, {
      environment: environment(),
      memoryLimitMb: 512,
      backend: dockerBackend(),
    });
    const result = await worker.run(shellJob("job-echo", "echo hello-docker"));
    expect(result.ok).toBe(true);
    expect(result.output).toContain("hello-docker");
    expect(result.isolation?.level).toBe("docker");
    expect(result.isolation?.note).toContain("fake-image:latest");
    // Sổ công sức: thời lượng có thật, CPU/bộ nhớ để null (CLI không đại diện cho việc):
    expect(result.metrics?.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.metrics?.cpuMs).toBeNull();
    expect(result.metrics?.peakMemoryBytes).toBeNull();

    const calls = await dockerCalls();
    const run = calls.find((c) => c[0] === "run");
    expect(run).toBeDefined();
    expect(run).toContain("--network");
    expect(run).toContain("none");
    expect(run).toContain("--rm");
    expect(run?.[run.indexOf("--name") + 1]).toBe("ai-os-job-echo-a0");
    expect(run?.[run.indexOf("--memory") + 1]).toBe("512m");
    // Việc kết thúc bình thường: KHÔNG có lệnh kill hộp nào:
    expect(calls.some((c) => c[0] === "kill")).toBe(false);
  });

  it("mã thoát của việc trong hộp đi qua nguyên vẹn (exit 3 → failed, exitCode 3)", async () => {
    const worker = new ShellWorker(5000, {
      environment: environment(),
      memoryLimitMb: 512,
      backend: dockerBackend(),
    });
    const result = await worker.run(shellJob("job-exit", "exit 3"));
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(3);
    expect(result.isolation?.level).toBe("docker");
  });

  it("quá trần thời gian: hộp bị giết THEO TÊN bằng docker kill + rm -f, tiến trình trong hộp chết thật", async () => {
    const worker = new ShellWorker(300, {
      environment: environment(),
      memoryLimitMb: 512,
      backend: dockerBackend(),
    });
    const started = Date.now();
    const result = await worker.run(shellJob("job-sleep", "sleep 30"));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.isolation?.level).toBe("docker");

    const calls = await dockerCalls();
    const kill = calls.find((c) => c[0] === "kill");
    const rmCall = calls.find((c) => c[0] === "rm");
    expect(kill?.[kill.length - 1]).toBe("ai-os-job-sleep-a0");
    expect(rmCall?.[rmCall.length - 1]).toBe("ai-os-job-sleep-a0");
    // Tiến trình trong hộp (pid fake docker ghi khi run) đã chết:
    const pid = Number(
      await readFile(
        join(root, "state", "ai-os-job-sleep-a0.pid"),
        "utf8",
      ),
    );
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("việc agent: prompt truyền qua stdin của CLI docker vào hộp, đầu ra của agent đi ra nguyên vẹn", async () => {
    const worker = new AgentWorker(
      { command: "cat", args: [] },
      5000,
      {
        environment: environment(),
        memoryLimitMb: 512,
        backend: dockerBackend(),
      },
    );
    const result = await worker.run(agentJob("job-agent", "xin chào hộp"));
    expect(result.ok).toBe(true);
    expect(result.output).toContain("xin chào hộp");
    expect(result.isolation?.level).toBe("docker");
    const calls = await dockerCalls();
    const run = calls.find((c) => c[0] === "run");
    expect(run?.[run.length - 1]).toBe("cat");
  });

  it("docker 'không khả dụng' ở đường worker: việc vẫn chạy qua backend namespace dự phòng, ghi chú hạ cấp nổi bật trong đầu ra", async () => {
    const { isolator } = fakeIsolator("namespaces");
    const backend = new DockerSandboxBackend({
      image: "fake-image:latest",
      cpus: 1,
      fallback: new NamespaceSandboxBackend(isolator),
      probe: async () => false,
      user: () => null,
    });
    const worker = new ShellWorker(5000, {
      environment: environment(),
      memoryLimitMb: 512,
      backend,
    });
    const result = await worker.run(shellJob("job-degraded", "echo van-chay"));
    expect(result.ok).toBe(true);
    expect(result.output).toContain("van-chay");
    expect(result.isolation?.level).toBe("namespaces");
    expect(result.isolation?.note).toContain("DOCKER KHÔNG KHẢ DỤNG");
    expect(result.output).toContain("DOCKER KHÔNG KHẢ DỤNG");
  });
});

describe("công tắc mạng cho việc agent + env bí mật qua Docker — cải tiến 22", () => {
  const baseSpec: DockerLaunchSpec = {
    image: "alpine:latest",
    cpus: 1,
    memoryLimitMb: 512,
    workDir: "/hop/viec-1",
    env: { PATH: "/usr/bin:/bin" },
    user: { uid: 1000, gid: 1000 },
    containerName: "ai-os-job-1-a0",
    argv: ["my-agent", "run"],
  };

  it("buildDockerArgs với networkAllowed: KHÔNG có --network none, các cờ an toàn khác giữ nguyên", () => {
    const args = buildDockerArgs({ ...baseSpec, networkAllowed: true });
    expect(args).not.toContain("--network");
    expect(args).not.toContain("none");
    expect(args).toContain("--rm");
    expect(args).toContain("--memory");
    expect(args.slice(-3)).toEqual(["alpine:latest", "my-agent", "run"]);
  });

  it("buildDockerArgs mặc định: vẫn --network none như cũ", () => {
    const args = buildDockerArgs(baseSpec);
    const idx = args.indexOf("--network");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe("none");
  });

  it("dockerIsolationNote với networkAllowed: câu đầu nói MẠNG BẬT theo cấu hình chủ, không nói mạng tắt", () => {
    const note = dockerIsolationNote({
      image: "alpine:latest",
      cpus: 1,
      memoryLimitMb: 512,
      user: { uid: 1000, gid: 1000 },
      networkAllowed: true,
    });
    expect(note).toContain("MẠNG BẬT theo cấu hình chủ (agentAllowNetwork=true)");
    expect(note).not.toContain("mạng tắt");
  });

  it("env trông giống bí mật: chỉ truyền TÊN biến (-e TÊN), giá trị không nằm trên dòng lệnh docker", () => {
    const args = buildDockerArgs({
      ...baseSpec,
      env: {
        PATH: "/usr/bin:/bin",
        AIOS_AGENT_API_KEY: "gia-tri-khoa-that",
        MY_TOKEN: "gia-tri-token",
      },
    });
    expect(args).toContain("PATH=/usr/bin:/bin");
    expect(args).toContain("AIOS_AGENT_API_KEY");
    expect(args).not.toContain("AIOS_AGENT_API_KEY=gia-tri-khoa-that");
    expect(args.join(" ")).not.toContain("gia-tri-khoa-that");
    expect(args).toContain("MY_TOKEN");
    expect(args.join(" ")).not.toContain("gia-tri-token");
  });

  it("NamespaceSandboxBackend: bối cảnh allowNetwork=true được truyền xuống bộ bọc thành networkAllowed=true", async () => {
    const seenContexts: unknown[] = [];
    const isolator: JobIsolator = {
      async wrap(commandLine: string): Promise<IsolatedLaunch> {
        return {
          file: "sh",
          args: ["-c", commandLine],
          level: "none",
          note: isolationNote("none"),
        };
      },
      async wrapArgv(
        argv: readonly string[],
        context?: { workDir?: string; networkAllowed?: boolean },
      ): Promise<IsolatedLaunch> {
        seenContexts.push(context);
        return {
          file: argv[0] ?? "sh",
          args: argv.slice(1),
          level: "none",
          note: isolationNote("none"),
        };
      },
    };
    const backend = new NamespaceSandboxBackend(isolator);
    await backend.prepareArgv(["my-agent"], { ...CONTEXT, allowNetwork: true });
    await backend.prepareArgv(["my-agent"], CONTEXT);
    expect(seenContexts).toEqual([
      { workDir: CONTEXT.workDir, networkAllowed: true },
      { workDir: CONTEXT.workDir, networkAllowed: false },
    ]);
  });

  it("DockerSandboxBackend (docker khả dụng): bối cảnh allowNetwork=true → lần chạy không --network none, ghi chú MẠNG BẬT", async () => {
    const backend = new DockerSandboxBackend({
      image: "alpine:latest",
      cpus: 1,
      fallback: new NamespaceSandboxBackend(fakeIsolator("none").isolator),
      probe: async () => true,
      user: () => ({ uid: 1000, gid: 1000 }),
    });
    const launch = await backend.prepareArgv(["my-agent"], {
      ...CONTEXT,
      allowNetwork: true,
    });
    expect(launch.level).toBe("docker");
    expect(launch.args).not.toContain("--network");
    expect(launch.note).toContain("MẠNG BẬT theo cấu hình chủ");
    const closed = await backend.prepareArgv(["my-agent"], CONTEXT);
    expect(closed.args).toContain("--network");
    expect(closed.note).toContain("mạng tắt --network none");
  });
});
