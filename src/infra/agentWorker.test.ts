import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJob, type Job } from "../domain/job.js";
import type {
  IsolationLevel,
  SandboxBackend,
  SandboxLaunch,
  SandboxLaunchContext,
} from "../domain/ports.js";
import {
  AGENT_USAGE_FILE_NAME,
  AgentWorker,
  describeAgentCommand,
  parseAgentUsageFile,
  redactAgentArg,
  resolveAgentArgs,
  type AgentWorkerConfig,
} from "./agentWorker.js";
import { jobDirName } from "./jobDir.js";
import {
  isolationNote,
  type IsolatedLaunch,
  type JobIsolator,
  type WrapContext,
} from "./isolation.js";
import { MockAgentWorker } from "./mockAgentWorker.js";
import { SandboxWorkerEnvironment } from "./workerEnvironment.js";

function agentJob(prompt: string): Job {
  return agentJobWithId("job-agent-1", prompt);
}

function agentJobWithId(id: string, prompt: string): Job {
  return createJob({
    id,
    title: "Việc agent",
    kind: "agent",
    commandLine: prompt,
    cost: 1,
    createdAt: "2026-11-28T00:00:00.000Z",
  });
}

// Tuỳ chọn "không trần bộ nhớ" cho các test hành vi cũ: agent vẫn qua
// cổng môi trường (thư mục tạm dưới /tmp, env là env thật của tiến trình
// test) nhưng spawn trực tiếp, không vỏ bọc ulimit.
const NO_LIMIT_OPTIONS = {
  environment: new SandboxWorkerEnvironment(
    join(tmpdir(), "ai-os-agent-worker-test"),
  ),
  memoryLimitMb: 0,
};

// Môi trường cha GIẢ có chủ đích — cùng bộ như shellWorker.test.ts: chứa
// cả biến an toàn (phải được giữ) lẫn biến bí mật theo mọi họ nhạy cảm
// (phải bị gột sạch). Tiêm vào cổng môi trường để test không đụng vào
// process.env thật của tiến trình test.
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

// Lệnh "agent" vô hại đóng vai agent thật trong test: đọc stdin (prompt)
// rồi in lại kèm tiền tố — nhờ vậy kiểm chứng được prompt truyền qua stdin.
const ECHO_AGENT = {
  command: "node",
  args: [
    "-e",
    "let d='';process.stdin.setEncoding('utf8');" +
      "process.stdin.on('data',(c)=>{d+=c;});" +
      "process.stdin.on('end',()=>{process.stdout.write('AGENT-ECHO: '+d);});",
  ],
};

describe("MockAgentWorker — worker agent giả ghi lại prompt", () => {
  it("ghi lại đúng prompt đã nhận, nguyên văn, và trả đầu ra thành công", async () => {
    const worker = new MockAgentWorker();
    const result = await worker.run(agentJob("Tóm tắt doanh thu tháng 11"));
    expect(worker.receivedPrompts).toEqual(["Tóm tắt doanh thu tháng 11"]);
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("Tóm tắt doanh thu tháng 11");
  });

  it("prompt theo kịch bản lỗi thì trả thất bại — prompt vẫn được ghi lại", async () => {
    const worker = new MockAgentWorker();
    const result = await worker.run(agentJob("mock-fail: hãy lỗi đi"));
    expect(worker.receivedPrompts).toEqual(["mock-fail: hãy lỗi đi"]);
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
  });
});

describe("AgentWorker — adapter lệnh agent ngoài thật (lệnh vô hại đóng vai)", () => {
  it("truyền prompt qua stdin đúng nguyên văn và thu được đầu ra của agent", async () => {
    const worker = new AgentWorker(ECHO_AGENT, 5000, NO_LIMIT_OPTIONS);
    const result = await worker.run(agentJob("Xin chào agent"));
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe("AGENT-ECHO: Xin chào agent");
  });

  it("lệnh agent thoát mã khác 0 thì kết quả là thất bại kèm đúng mã thoát", async () => {
    const worker = new AgentWorker(
      { command: "node", args: ["-e", "process.exit(3)"] },
      5000,
      NO_LIMIT_OPTIONS,
    );
    const result = await worker.run(agentJob("Hãy lỗi đi"));
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(3);
  });

  it("agent chạy quá trần thời gian thì bị giết và báo thất bại", async () => {
    const worker = new AgentWorker(
      { command: "node", args: ["-e", "setTimeout(() => {}, 30000)"] },
      150,
      NO_LIMIT_OPTIONS,
    );
    const result = await worker.run(agentJob("Hãy chạy thật lâu"));
    expect(result.ok).toBe(false);
    expect(result.output).toContain("quá thời gian tối đa 150ms");
  });

  it("đầu ra vượt trần dung lượng thì bị cắt và báo thất bại", async () => {
    const worker = new AgentWorker(
      {
        command: "node",
        args: ["-e", "process.stdout.write('x'.repeat(200 * 1024))"],
      },
      5000,
      NO_LIMIT_OPTIONS,
    );
    const result = await worker.run(agentJob("Hãy in thật nhiều"));
    expect(result.ok).toBe(false);
    expect(result.output).toContain("vượt trần");
    expect(result.output.length).toBeLessThan(100 * 1024);
  });
});

describe("AgentWorker — qua cổng môi trường (thắt chặt như worker shell)", () => {
  let sandboxRoot: string;

  beforeEach(async () => {
    sandboxRoot = await mkdtemp(join(tmpdir(), "ai-os-agent-sandbox-test-"));
  });

  afterEach(async () => {
    await rm(sandboxRoot, { recursive: true, force: true });
  });

  function makeAgentWorker(
    config: AgentWorkerConfig,
    memoryLimitMb = 0,
  ): AgentWorker {
    return new AgentWorker(config, 5000, {
      environment: new SandboxWorkerEnvironment(sandboxRoot, PARENT_ENV),
      memoryLimitMb,
    });
  }

  // Agent giả lập in ra thư mục làm việc + mọi biến môi trường nó thấy —
  // nhờ vậy kiểm chứng được cả cwd lẫn việc gột env từ phía agent.
  const ENV_AGENT: AgentWorkerConfig = {
    command: "node",
    args: [
      "-e",
      "console.log('PWD=' + process.cwd());" +
        "for (const [k, v] of Object.entries(process.env)) console.log(k + '=' + v);",
    ],
  };

  it("gột biến môi trường + cwd riêng: agent chỉ thấy danh sách an toàn, HOME và thư mục chạy là hộp của việc, không thấy bí mật của cha", async () => {
    const job = agentJobWithId("job-agent-env-1", "prompt bất kỳ");
    const result = await makeAgentWorker(ENV_AGENT).run(job);
    expect(result.ok).toBe(true);
    const out = result.output;
    // cwd đúng thư mục riêng của việc dưới gốc hộp cát:
    expect(out).toContain(`PWD=${join(sandboxRoot, "job-agent-env-1")}`);
    // Danh sách an toàn đi qua nguyên vẹn:
    expect(out).toContain("PATH=/usr/bin:/bin");
    expect(out).toContain("LANG=vi_VN.UTF-8");
    expect(out).toContain("TZ=Asia/Tokyo");
    expect(out).toContain("USER=nguoi-kiem-thu");
    // HOME bị thay bằng thư mục riêng của việc, không phải nhà của cha:
    expect(out).toContain(`HOME=${join(sandboxRoot, "job-agent-env-1")}`);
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

  it("agent ghi file theo đường tương đối: file nằm trong thư mục riêng của việc, không thoát ra thư mục chạy của OS", async () => {
    // Agent đóng vai bằng sh: ghi một file theo đường dẫn tương đối.
    const job = agentJobWithId("job-agent-file-1", "prompt bất kỳ");
    const worker = makeAgentWorker({
      command: "sh",
      args: ["-c", "echo noi-dung-agent > agent-out.txt"],
    });
    const result = await worker.run(job);
    expect(result.ok).toBe(true);
    // File nằm đúng trong hộp của việc:
    const inside = join(sandboxRoot, "job-agent-file-1", "agent-out.txt");
    await expect(readFile(inside, "utf8")).resolves.toContain("noi-dung-agent");
    // Và KHÔNG xuất hiện ở thư mục làm việc của tiến trình cha (nơi OS chạy):
    await expect(
      stat(join(process.cwd(), "agent-out.txt")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("vỏ bọc ulimit (khi có trần bộ nhớ) vẫn truyền prompt qua stdin nguyên vẹn", async () => {
    // `cat` đóng vai agent: đọc stdin (prompt) rồi in lại. Chạy dưới vỏ
    // bọc sh + exec với trần 128MB — chứng minh prompt vẫn tới đúng agent
    // và agent nhẹ vẫn chạy được dưới trần.
    const job = agentJobWithId("job-agent-wrap-1", "prompt-qua-vo-boc");
    const worker = makeAgentWorker({ command: "cat", args: [] }, 128);
    const result = await worker.run(job);
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe("prompt-qua-vo-boc");
  });

  it("agent ăn bộ nhớ quá giới hạn cấu hình thì failed kèm lý do rõ ràng", async () => {
    // Trần 128MB; agent python3 xin cấp phát 300MB — hệ điều hành từ
    // chối cấp phát (MemoryError), việc phải failed và đầu ra phải nêu
    // rõ lý do là vượt giới hạn bộ nhớ.
    const job = agentJobWithId("job-agent-mem-1", "prompt bất kỳ");
    const worker = makeAgentWorker(
      {
        command: "python3",
        args: ["-c", "x = bytearray(300*1024*1024); print(len(x))"],
      },
      128,
    );
    const result = await worker.run(job);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("vượt giới hạn bộ nhớ 128MB");
    expect(result.output).toContain("ulimit -v");
  });

  it("agent nhẹ chạy bình thường dưới cùng giới hạn bộ nhớ (trần không chặn oan)", async () => {
    const job = agentJobWithId("job-agent-mem-2", "prompt bất kỳ");
    const worker = makeAgentWorker(
      { command: "python3", args: ["-c", "print('nhe-nhang')"] },
      128,
    );
    const result = await worker.run(job);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("nhe-nhang");
  });
});

describe("AgentWorker — trần thời gian riêng của việc agent", () => {
  function timedAgentJob(id: string, timeoutMs?: number): Job {
    return createJob({
      id,
      title: "Việc agent có trần riêng",
      kind: "agent",
      commandLine: "prompt bất kỳ",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
      timeoutMs,
    });
  }

  it("trần riêng của việc agent thắng trần mặc định: agent ngủ 30 giây bị giết ở trần riêng 200ms", async () => {
    // Trần mặc định của OS đặt rất dài (30s) — nếu trần riêng bị bỏ qua,
    // test này sẽ phải chờ gần 30 giây thay vì bị cắt ngay.
    const worker = new AgentWorker(
      { command: "node", args: ["-e", "setTimeout(() => {}, 30000)"] },
      30_000,
      NO_LIMIT_OPTIONS,
    );
    const started = Date.now();
    const result = await worker.run(timedAgentJob("job-agent-tmo-1", 200));
    const elapsed = Date.now() - started;
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.output).toContain("quá thời gian cho phép 0.2 giây");
    expect(elapsed).toBeLessThan(10_000);
  });

  it("agent nhanh dưới trần riêng chạy xong bình thường, prompt vẫn truyền qua stdin nguyên văn", async () => {
    const worker = new AgentWorker(ECHO_AGENT, 30_000, NO_LIMIT_OPTIONS);
    const job = timedAgentJob("job-agent-tmo-2", 5000);
    const result = await worker.run(job);
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe("AGENT-ECHO: prompt bất kỳ");
    expect(result.timedOut).toBeUndefined();
  });
});

describe("AgentWorker — tầng cách ly mức hệ điều hành (bộ bọc giả)", () => {
  // Mọi bộ bọc giả ở đây đều cho wrap() (đường DÒNG LỆNH của worker
  // shell) NÉM LỖI: worker agent spawn theo mảng tham số nên chỉ được
  // bọc qua wrapArgv — gọi nhầm đường là test đỏ ngay.
  function throwingWrap(): Promise<IsolatedLaunch> {
    throw new Error("worker agent không được gọi wrap() — phải qua wrapArgv()");
  }

  /** Bộ bọc giả chạy argv qua một lớp sh chèn dấu rồi exec — dấu xuất hiện trong đầu ra chứng minh worker chạy đúng lệnh bộ bọc trả. */
  const markingIsolator: JobIsolator = {
    wrap: throwingWrap,
    async wrapArgv(argv: readonly string[]): Promise<IsolatedLaunch> {
      return {
        file: "sh",
        args: [
          "-c",
          'echo DA-BOC-CACH-LY; exec "$@"',
          "ai-os-agent-test",
          ...argv,
        ],
        level: "namespaces",
        note: isolationNote("namespaces"),
      };
    },
  };

  /** Bộ bọc giả ghi lại argv nhận được rồi trả chạy thẳng (không bọc thật), ở mức chỉ định. */
  function capturingIsolator(level: IsolationLevel) {
    const seen: string[][] = [];
    const isolator: JobIsolator = {
      wrap: throwingWrap,
      async wrapArgv(argv: readonly string[]): Promise<IsolatedLaunch> {
        seen.push([...argv]);
        const head = argv[0];
        if (head === undefined) {
          throw new Error("argv rỗng");
        }
        return {
          file: head,
          args: argv.slice(1),
          level,
          note: isolationNote(level),
        };
      },
    };
    return { isolator, seen };
  }

  function workerWithIsolator(
    config: AgentWorkerConfig,
    isolator: JobIsolator,
    memoryLimitMb = 0,
    timeoutMs = 5000,
  ): AgentWorker {
    return new AgentWorker(config, timeoutMs, {
      environment: new SandboxWorkerEnvironment(
        join(tmpdir(), "ai-os-agent-iso-test"),
      ),
      memoryLimitMb,
      isolator,
    });
  }

  it("worker chạy đúng lệnh khởi chạy bộ bọc trả (dấu bọc trong đầu ra), prompt vẫn qua stdin nguyên vẹn, mức cách ly ghi vào kết quả", async () => {
    const worker = workerWithIsolator(ECHO_AGENT, markingIsolator);
    const result = await worker.run(
      agentJobWithId("job-agent-iso-1", "Xin chào trong namespace"),
    );
    expect(result.ok).toBe(true);
    expect(result.output).toContain("DA-BOC-CACH-LY");
    expect(result.output).toContain("AGENT-ECHO: Xin chào trong namespace");
    expect(result.isolation).toEqual({
      level: "namespaces",
      note: isolationNote("namespaces"),
    });
    expect(result.output).toContain("[cách ly: mạng tắt + mount riêng");
  });

  it("cấu trúc bọc khi CÓ trần bộ nhớ: bộ bọc nhận argv đã có vỏ ulimit nguyên vẹn (unshare bọc ngoài, ulimit + exec ở trong)", async () => {
    const { isolator, seen } = capturingIsolator("network");
    // cat đóng vai agent dưới trần 128MB: argv worker dựng phải là vỏ
    // sh ulimit + exec như cũ, và bộ bọc nhận ĐÚNG argv đó để bọc ngoài.
    const worker = workerWithIsolator({ command: "cat", args: [] }, isolator, 128);
    const result = await worker.run(
      agentJobWithId("job-agent-iso-2", "prompt-duoi-hai-lop-boc"),
    );
    expect(seen).toEqual([
      [
        "sh",
        "-c",
        'ulimit -v 131072; exec "$@"',
        "ai-os-agent",
        "cat",
      ],
    ]);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("prompt-duoi-hai-lop-boc");
    expect(result.isolation?.level).toBe("network");
  });

  it("cấu trúc bọc khi KHÔNG trần bộ nhớ: bộ bọc nhận đúng argv gốc của agent, không thêm vỏ nào", async () => {
    const { isolator, seen } = capturingIsolator("namespaces");
    const worker = workerWithIsolator(ECHO_AGENT, isolator, 0);
    const result = await worker.run(
      agentJobWithId("job-agent-iso-3", "prompt argv gốc"),
    );
    expect(seen).toEqual([["node", ...ECHO_AGENT.args]]);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("AGENT-ECHO: prompt argv gốc");
    expect(result.isolation?.level).toBe("namespaces");
  });

  it("cách ly không khả dụng (mức none): agent vẫn chạy bình thường, prompt nguyên vẹn, kết quả ghi rõ mức none", async () => {
    const { isolator } = capturingIsolator("none");
    const worker = workerWithIsolator(ECHO_AGENT, isolator);
    const result = await worker.run(
      agentJobWithId("job-agent-iso-4", "vẫn chạy khi không cách ly được"),
    );
    expect(result.ok).toBe(true);
    expect(result.output).toContain(
      "AGENT-ECHO: vẫn chạy khi không cách ly được",
    );
    expect(result.isolation?.level).toBe("none");
    expect(result.output).toContain("chỉ cổng môi trường");
  });

  it("agent FAILED trong tầng cách ly vẫn mang theo mức cách ly trong kết quả (không mất dấu khi lỗi)", async () => {
    const worker = workerWithIsolator(
      { command: "node", args: ["-e", "process.exit(3)"] },
      markingIsolator,
    );
    const result = await worker.run(
      agentJobWithId("job-agent-iso-5", "Hãy lỗi trong namespace"),
    );
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(3);
    expect(result.isolation?.level).toBe("namespaces");
    expect(result.output).toContain("[cách ly: mạng tắt");
  });

  it("trần thời gian vẫn trúng đúng agent QUA lớp bọc: agent ngủ 30 giây bị giết ở trần 150ms, kết quả vẫn mang mức cách ly", async () => {
    // Lớp bọc giả dùng exec để thay thế tiến trình — cùng kỷ luật PID
    // như vỏ ulimit và unshare --kill-child ở bản thật: tín hiệu giết
    // của worker phải tới được agent, không kẹt ở lớp bọc.
    const worker = workerWithIsolator(
      { command: "node", args: ["-e", "setTimeout(() => {}, 30000)"] },
      markingIsolator,
      0,
      150,
    );
    const started = Date.now();
    const result = await worker.run(
      agentJobWithId("job-agent-iso-6", "Hãy ngủ thật lâu"),
    );
    const elapsed = Date.now() - started;
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.output).toContain("quá thời gian tối đa 150ms");
    expect(result.isolation?.level).toBe("namespaces");
    expect(elapsed).toBeLessThan(10_000);
  });

  it("sau unshare phải giết bằng SIGKILL: agent cố tình LỜ SIGTERM vẫn bị cắt đúng trần (bản bọc giả mức namespaces)", async () => {
    // Agent cài bẫy nuốt SIGTERM rồi ngủ 30 giây. Nếu worker giết lớp
    // bọc bằng SIGTERM như đường không cách ly, agent này không bao
    // giờ chết và test treo — đây là bản thu nhỏ của lỗi thật đã gặp
    // với unshare (nó chặn SIGTERM trong lúc chờ việc con). Worker
    // phải chọn SIGKILL cho mức namespaces/network thì mới cắt được.
    const worker = workerWithIsolator(
      {
        command: "node",
        args: [
          "-e",
          "process.on('SIGTERM', () => {}); setTimeout(() => {}, 30000)",
        ],
      },
      markingIsolator,
      0,
      200,
    );
    const started = Date.now();
    const result = await worker.run(
      agentJobWithId("job-agent-iso-8", "Hãy lờ SIGTERM đi"),
    );
    const elapsed = Date.now() - started;
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.isolation?.level).toBe("namespaces");
    expect(elapsed).toBeLessThan(10_000);
  });

  it("mức jail+pid vẫn giết bằng SIGKILL: agent lờ SIGTERM bị cắt đúng trần sau khi bọc thêm --pid --fork (hồi quy)", async () => {
    // Như test SIGTERM ở trên nhưng lớp bọc khai mức "jail+pid":
    // thêm PID namespace vào đường bọc KHÔNG được làm worker lùi
    // về SIGTERM — unshare vẫn chặn SIGTERM khi chờ việc con (nay
    // là PID 1 của namespace mới), chỉ SIGKILL + --kill-child mới
    // cắt được.
    const pidMarkingIsolator: JobIsolator = {
      wrap: throwingWrap,
      async wrapArgv(argv: readonly string[]): Promise<IsolatedLaunch> {
        return {
          file: "sh",
          args: [
            "-c",
            'echo DA-BOC-JAIL-PID; exec "$@"',
            "ai-os-agent-test",
            ...argv,
          ],
          level: "jail+pid",
          note: isolationNote("jail+pid"),
        };
      },
    };
    const worker = workerWithIsolator(
      {
        command: "node",
        args: [
          "-e",
          "process.on('SIGTERM', () => {}); setTimeout(() => {}, 30000)",
        ],
      },
      pidMarkingIsolator,
      0,
      200,
    );
    const started = Date.now();
    const result = await worker.run(
      agentJobWithId("job-agent-iso-9", "Hãy lờ SIGTERM trong jail+pid"),
    );
    const elapsed = Date.now() - started;
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.isolation?.level).toBe("jail+pid");
    expect(elapsed).toBeLessThan(10_000);
  });

  it("không lắp bộ bọc: kết quả KHÔNG có trường isolation, đầu ra không có dòng cách ly — hành vi cũ nguyên vẹn", async () => {
    const worker = new AgentWorker(ECHO_AGENT, 5000, NO_LIMIT_OPTIONS);
    const result = await worker.run(
      agentJobWithId("job-agent-iso-7", "như cũ"),
    );
    expect(result.ok).toBe(true);
    expect(result.output).toBe("AGENT-ECHO: như cũ");
    expect(result.isolation).toBeUndefined();
    expect(result.output).not.toContain("[cách ly:");
  });

  it("worker truyền THƯ MỤC VIỆC vào bối cảnh bọc argv (mức jail cần nó làm vùng ghi duy nhất)", async () => {
    const seenContexts: (WrapContext | undefined)[] = [];
    const contextCapturingIsolator: JobIsolator = {
      wrap: throwingWrap,
      async wrapArgv(
        argv: readonly string[],
        context?: WrapContext,
      ): Promise<IsolatedLaunch> {
        seenContexts.push(context);
        const head = argv[0];
        if (head === undefined) {
          throw new Error("argv rỗng");
        }
        return {
          file: head,
          args: argv.slice(1),
          level: "jail",
          note: isolationNote("jail"),
        };
      },
    };
    const worker = workerWithIsolator(ECHO_AGENT, contextCapturingIsolator);
    const result = await worker.run(
      agentJobWithId("job-agent-ctx-1", "bối cảnh argv"),
    );
    expect(result.ok).toBe(true);
    // Thư mục việc do cổng môi trường của workerWithIsolator cấp,
    // kèm công tắc mạng của worker (mặc định false — cải tiến 22):
    expect(seenContexts).toEqual([
      {
        workDir: join(
          tmpdir(),
          "ai-os-agent-iso-test",
          "job-agent-ctx-1",
        ),
        networkAllowed: false,
      },
    ]);
    expect(result.isolation?.level).toBe("jail");
  });
});

describe("AgentWorker — sổ công sức (metrics) của lần chạy", () => {
  it("việc agent chạy xong: kết quả mang thời lượng + CPU/bộ nhớ đo được, signal null", async () => {
    const worker = new AgentWorker(
      {
        command: "node",
        args: ["-e", "setTimeout(() => process.stdout.write('xong'), 200);"],
      },
      5000,
      NO_LIMIT_OPTIONS,
    );
    const result = await worker.run(agentJob("việc agent có số đo"));
    expect(result.ok).toBe(true);
    expect(result.metrics).toBeDefined();
    expect(result.metrics?.durationMs).toBeGreaterThanOrEqual(150);
    expect(result.metrics?.durationMs).toBeLessThan(3000);
    expect(result.metrics?.cpuMs).not.toBeNull();
    expect(result.metrics?.peakMemoryBytes).not.toBeNull();
    expect(result.metrics?.peakMemoryBytes as number).toBeGreaterThan(0);
    expect(result.signal).toBeNull();
  });

  it("việc agent bị giết vì quá trần: metrics ghi thời lượng thực tới lúc bị giết", async () => {
    const worker = new AgentWorker(
      {
        command: "node",
        args: ["-e", "setTimeout(() => {}, 5000);"],
      },
      200,
      NO_LIMIT_OPTIONS,
    );
    const result = await worker.run(agentJob("việc agent quá trần"));
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.metrics?.durationMs).toBeGreaterThanOrEqual(150);
    expect(result.metrics?.durationMs).toBeLessThan(2000);
    expect(result.signal).toBe("SIGTERM");
  });
});

describe("resolveAgentArgs — hợp đồng prompt linh hoạt (cải tiến 22)", () => {
  it("không có {prompt}: tham số nguyên vẹn, prompt đi qua stdin", () => {
    const resolved = resolveAgentArgs(
      { command: "my-agent", args: ["run", "--quiet"] },
      "Nội dung prompt",
    );
    expect(resolved.args).toEqual(["run", "--quiet"]);
    expect(resolved.promptViaStdin).toBe(true);
  });

  it("có {prompt}: thay prompt vào đúng vị trí, prompt không còn qua stdin", () => {
    const resolved = resolveAgentArgs(
      { command: "my-agent", args: ["ask", "{prompt}", "--json"] },
      "Tóm tắt báo cáo",
    );
    expect(resolved.args).toEqual(["ask", "Tóm tắt báo cáo", "--json"]);
    expect(resolved.promptViaStdin).toBe(false);
  });

  it("{prompt} nằm trong một tham số dài hơn và lặp lại: thay mọi chỗ", () => {
    const resolved = resolveAgentArgs(
      { command: "my-agent", args: ["--q={prompt}", "{prompt} và {prompt}"] },
      "X",
    );
    expect(resolved.args).toEqual(["--q=X", "X và X"]);
  });

  it("prompt chứa ký tự đặc biệt vẫn là ĐÚNG MỘT phần tử mảng — không vỡ lệnh", () => {
    const nasty = 'a"; rm -rf /; $(whoami) `id` | cat';
    const resolved = resolveAgentArgs(
      { command: "my-agent", args: ["{prompt}"] },
      nasty,
    );
    expect(resolved.args).toEqual([nasty]);
  });
});

describe("describeAgentCommand / redactAgentArg — che giấu bí mật khi ghi nhật ký", () => {
  it("lệnh và tham số thường giữ nguyên, đọc được", () => {
    expect(
      describeAgentCommand("my-agent", ["run", "--model", "gpt-x", "hỏi đáp"]),
    ).toBe("my-agent run --model gpt-x hỏi đáp");
  });

  it("giá trị khoá đã biết (truyền qua envPassthrough) bị thay bằng *** ở mọi nơi nó xuất hiện", () => {
    const secret = "khoa-bi-mat-123456";
    const described = describeAgentCommand(
      "my-agent",
      ["--header", `Authorization: Bearer ${secret}`, secret],
      [secret],
    );
    expect(described).not.toContain(secret);
    expect(described).toContain("***");
  });

  it("giá trị tự trông giống khoá (sk-...) bị che kể cả khi không khai trước", () => {
    expect(redactAgentArg("sk-abcdefgh12345678", [])).toBe("***");
  });

  it("tham số đứng sau cờ bí mật (--api-key) bị che", () => {
    expect(
      describeAgentCommand("my-agent", ["--api-key", "gia-tri-nhay-cam"]),
    ).toBe("my-agent --api-key ***");
  });

  it("gán TÊN=giá trị có tên giống bí mật bị che vế phải, giữ tên", () => {
    expect(redactAgentArg("OPENAI_API_KEY=abc123", [])).toBe(
      "OPENAI_API_KEY=***",
    );
    expect(redactAgentArg("MODEL=gpt-x", [])).toBe("MODEL=gpt-x");
  });
});

describe("AgentWorker — {prompt} qua argv và envPassthrough, trọn đường spawn thật", () => {
  it("mẫu {prompt}: prompt tới agent qua argv nguyên vẹn (ký tự đặc biệt không vỡ), stdin trống", async () => {
    // Agent giả: in lại argv (từ phần tử sau script) + độ dài stdin.
    const script =
      "let d='';process.stdin.setEncoding('utf8');" +
      "process.stdin.on('data',(c)=>{d+=c;});" +
      "process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({argv:process.argv.slice(1),stdinLen:d.length}));});";
    const worker = new AgentWorker(
      { command: "node", args: ["-e", script, "hỏi: {prompt}"] },
      5000,
      NO_LIMIT_OPTIONS,
    );
    const nasty = 'x"; rm -rf /; $(id)';
    const result = await worker.run(agentJob(nasty));
    expect(result.ok).toBe(true);
    const seen = JSON.parse(result.output) as {
      argv: string[];
      stdinLen: number;
    };
    expect(seen.argv).toEqual([`hỏi: ${nasty}`]);
    expect(seen.stdinLen).toBe(0);
  });

  it("envPassthrough: đúng biến được khai mới xuống được agent, biến bí mật khác vẫn bị gột", async () => {
    const script =
      "process.stdout.write(JSON.stringify({" +
      "key: process.env.AIOS_AGENT_API_KEY ?? null," +
      "fake: process.env.FAKE_API_KEY ?? null," +
      "token: process.env.GITHUB_TOKEN ?? null}));";
    const parentEnv: NodeJS.ProcessEnv = {
      ...PARENT_ENV,
      AIOS_AGENT_API_KEY: "khoa-gia-cho-test",
    };
    const worker = new AgentWorker(
      {
        command: "node",
        args: ["-e", script],
        envPassthrough: ["AIOS_AGENT_API_KEY"],
      },
      5000,
      {
        environment: new SandboxWorkerEnvironment(
          join(tmpdir(), "ai-os-agent-worker-test"),
          parentEnv,
        ),
        memoryLimitMb: 0,
        parentEnv,
      },
    );
    const result = await worker.run(agentJob("prompt bất kỳ"));
    expect(result.ok).toBe(true);
    const seen = JSON.parse(result.output) as {
      key: string | null;
      fake: string | null;
      token: string | null;
    };
    expect(seen.key).toBe("khoa-gia-cho-test");
    expect(seen.fake).toBeNull();
    expect(seen.token).toBeNull();
    // Khoá KHÔNG được rò vào mô tả lệnh ghi nhật ký.
    expect(result.agentCommand).toBeDefined();
    expect(result.agentCommand).not.toContain("khoa-gia-cho-test");
  });

  it("mọi kết quả mang agentCommand đã che giấu: giá trị khoá nằm trong tham số cũng bị che", async () => {
    const parentEnv: NodeJS.ProcessEnv = {
      ...PARENT_ENV,
      AIOS_AGENT_API_KEY: "khoa-gia-cho-test",
    };
    const worker = new AgentWorker(
      {
        command: "node",
        // Giá trị khoá nằm thẳng trong tham số (kịch bản chủ lỡ cấu
        // hình vậy) — mô tả lệnh ghi nhật ký vẫn phải che nó. Đường
        // cờ --api-key được kiểm chứng ở test đơn vị describeAgentCommand.
        args: ["-e", "process.stdout.write('ok')", "khoa-gia-cho-test"],
        envPassthrough: ["AIOS_AGENT_API_KEY"],
      },
      5000,
      {
        environment: new SandboxWorkerEnvironment(
          join(tmpdir(), "ai-os-agent-worker-test"),
          parentEnv,
        ),
        memoryLimitMb: 0,
        parentEnv,
      },
    );
    const result = await worker.run(agentJob("prompt bất kỳ"));
    expect(result.ok).toBe(true);
    expect(result.agentCommand).toContain("node");
    expect(result.agentCommand).not.toContain("khoa-gia-cho-test");
    expect(result.agentCommand).toContain("***");
  });
});

describe("AgentWorker — công tắc mạng chỉ áp cho agent (qua bối cảnh backend)", () => {
  function capturingBackend() {
    const contexts: SandboxLaunchContext[] = [];
    const backend: SandboxBackend = {
      kind: "namespaces",
      async prepareCommandLine(): Promise<SandboxLaunch> {
        throw new Error("worker agent không dùng đường dòng lệnh");
      },
      async prepareArgv(
        argv: readonly string[],
        context: SandboxLaunchContext,
      ): Promise<SandboxLaunch> {
        contexts.push(context);
        return {
          file: argv[0] ?? "sh",
          args: argv.slice(1),
          level: "none",
          note: isolationNote("none"),
          killSignal: "SIGTERM",
          forceKill: null,
          sampleProcessTree: true,
        };
      },
    };
    return { backend, contexts };
  }

  it("allowNetwork=true trong tuỳ chọn worker → bối cảnh backend nhận allowNetwork=true", async () => {
    const { backend, contexts } = capturingBackend();
    const worker = new AgentWorker(ECHO_AGENT, 5000, {
      ...NO_LIMIT_OPTIONS,
      backend,
      allowNetwork: true,
    });
    const result = await worker.run(agentJob("prompt qua backend"));
    expect(result.ok).toBe(true);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.allowNetwork).toBe(true);
  });

  it("mặc định (không đặt allowNetwork) → bối cảnh backend nhận allowNetwork=false", async () => {
    const { backend, contexts } = capturingBackend();
    const worker = new AgentWorker(ECHO_AGENT, 5000, {
      ...NO_LIMIT_OPTIONS,
      backend,
    });
    const result = await worker.run(agentJob("prompt qua backend"));
    expect(result.ok).toBe(true);
    expect(contexts[0]?.allowNetwork).toBe(false);
  });
});

// Lệnh "agent" đóng vai adapter biết kênh phụ usage (cải tiến 30):
// ghi JSON usage vào đúng file biến AIOS_USAGE_FILE trỏ tới rồi in
// một câu trả lời thường — nhờ vậy kiểm chứng được cả đường đi của
// file lẫn việc đầu ra của việc KHÔNG chứa nội dung file usage.
function usageWritingAgent(usageJson: string): AgentWorkerConfig {
  return {
    command: "node",
    args: [
      "-e",
      "const fs=require('node:fs');" +
        "let d='';process.stdin.setEncoding('utf8');" +
        "process.stdin.on('data',(c)=>{d+=c;});" +
        "process.stdin.on('end',()=>{" +
        `fs.writeFileSync(process.env.AIOS_USAGE_FILE, ${JSON.stringify(usageJson)});` +
        "process.stdout.write('AGENT-USAGE-DONE');});",
    ],
  };
}

const USAGE_SANDBOX_ROOT = join(tmpdir(), "ai-os-agent-worker-test");

function usageFilePathFor(jobId: string): string {
  return join(USAGE_SANDBOX_ROOT, jobDirName(jobId), AGENT_USAGE_FILE_NAME);
}

describe("AgentWorker — kênh phụ usage AIOS_USAGE_FILE (cải tiến 30)", () => {
  it("agent ghi file usage hợp lệ → WorkerResult.usage được điền, file bị xoá, đầu ra sạch", async () => {
    const job = agentJobWithId("job-usage-ok", "prompt có usage");
    const worker = new AgentWorker(
      usageWritingAgent(
        JSON.stringify({
          model: "model-gia-e2e",
          inputTokens: 1234,
          outputTokens: 567,
        }),
      ),
      5000,
      NO_LIMIT_OPTIONS,
    );
    const result = await worker.run(job);
    expect(result.ok).toBe(true);
    expect(result.usage).toEqual({
      model: "model-gia-e2e",
      inputTokens: 1234,
      outputTokens: 567,
    });
    // Đầu ra của việc là câu trả lời của agent — không chứa file usage.
    expect(result.output).toBe("AGENT-USAGE-DONE");
    expect(result.output).not.toContain("inputTokens");
    // File usage đã bị xoá khỏi thư mục riêng của việc.
    await expect(stat(usageFilePathFor(job.id))).rejects.toThrow();
  });

  it("file usage không phải JSON → usage vắng lặng lẽ, việc vẫn xong", async () => {
    const worker = new AgentWorker(
      usageWritingAgent("day khong phai json {{{"),
      5000,
      NO_LIMIT_OPTIONS,
    );
    const result = await worker.run(
      agentJobWithId("job-usage-hong", "prompt file hỏng"),
    );
    expect(result.ok).toBe(true);
    expect(result.usage).toBeUndefined();
    await expect(
      stat(usageFilePathFor("job-usage-hong")),
    ).rejects.toThrow();
  });

  it("file usage sai dạng (token âm) → usage vắng, việc vẫn xong", async () => {
    const worker = new AgentWorker(
      usageWritingAgent(
        JSON.stringify({ model: "m", inputTokens: -3, outputTokens: 5 }),
      ),
      5000,
      NO_LIMIT_OPTIONS,
    );
    const result = await worker.run(
      agentJobWithId("job-usage-sai-dang", "prompt số âm"),
    );
    expect(result.ok).toBe(true);
    expect(result.usage).toBeUndefined();
  });

  it("agent không ghi file usage nào (lệnh tuỳ biến) → usage vắng, hành vi như cũ", async () => {
    const worker = new AgentWorker(ECHO_AGENT, 5000, NO_LIMIT_OPTIONS);
    const result = await worker.run(
      agentJobWithId("job-usage-vang", "Xin chào agent"),
    );
    expect(result.ok).toBe(true);
    expect(result.output).toBe("AGENT-ECHO: Xin chào agent");
    expect(result.usage).toBeUndefined();
  });

  it("biến AIOS_USAGE_FILE chỉ mang TÊN FILE hiểu theo thư mục làm việc — dạng đúng ở mọi backend sandbox", async () => {
    const worker = new AgentWorker(
      {
        command: "node",
        args: [
          "-e",
          "process.stdout.write(process.env.AIOS_USAGE_FILE ?? 'VANG');",
        ],
      },
      5000,
      NO_LIMIT_OPTIONS,
    );
    const result = await worker.run(agentJobWithId("job-usage-env", "prompt"));
    expect(result.ok).toBe(true);
    expect(result.output).toBe(AGENT_USAGE_FILE_NAME);
  });

  it("file usage SÓT từ lần thử trước không bị đọc nhầm: worker xoá sẵn trước khi chạy", async () => {
    const job = agentJobWithId("job-usage-sot", "prompt lần thử mới");
    const stalePath = usageFilePathFor(job.id);
    await mkdir(join(USAGE_SANDBOX_ROOT, jobDirName(job.id)), {
      recursive: true,
    });
    await writeFile(
      stalePath,
      JSON.stringify({ model: "model-cu", inputTokens: 999, outputTokens: 888 }),
      "utf8",
    );
    const worker = new AgentWorker(ECHO_AGENT, 5000, NO_LIMIT_OPTIONS);
    const result = await worker.run(job);
    expect(result.ok).toBe(true);
    // Agent lần này không ghi gì — số cũ 999/888 KHÔNG được nhận.
    expect(result.usage).toBeUndefined();
    await expect(stat(stalePath)).rejects.toThrow();
  });
});

describe("parseAgentUsageFile — validate chặt nội dung file usage", () => {
  it("đầy đủ và hợp lệ → trả đúng ba trường", () => {
    expect(
      parseAgentUsageFile(
        JSON.stringify({ model: "m1", inputTokens: 10, outputTokens: 5 }),
      ),
    ).toEqual({ model: "m1", inputTokens: 10, outputTokens: 5 });
  });

  it("chỉ một phía token + không model → vẫn nhận phần có mặt", () => {
    expect(parseAgentUsageFile(JSON.stringify({ outputTokens: 7 }))).toEqual({
      outputTokens: 7,
    });
  });

  it("model bị cắt khoảng trắng hai đầu trước khi nhận", () => {
    expect(
      parseAgentUsageFile(
        JSON.stringify({ model: "  m2  ", inputTokens: 1 }),
      ),
    ).toEqual({ model: "m2", inputTokens: 1 });
  });

  it("trường lạ bị bỏ qua, không làm hỏng file", () => {
    expect(
      parseAgentUsageFile(
        JSON.stringify({ model: "m", inputTokens: 3, totalTokens: 9 }),
      ),
    ).toEqual({ model: "m", inputTokens: 3 });
  });

  it.each([
    ["không phải JSON", "xin chao {{{"],
    ["gốc là mảng", JSON.stringify([1, 2])],
    ["gốc là null", "null"],
    ["chỉ có model, không token nào", JSON.stringify({ model: "m" })],
    ["token là số thực", JSON.stringify({ inputTokens: 1.5 })],
    ["token là chuỗi số", JSON.stringify({ inputTokens: "12" })],
    ["token âm", JSON.stringify({ outputTokens: -1 })],
    [
      "token vượt số nguyên an toàn",
      // Viết tay dạng chuỗi: literal số này trong mã nguồn sẽ bị
      // eslint chặn (mất chính xác) — JSON thật từ adapter ngoài
      // đến dạng văn bản, đúng thứ parseAgentUsageFile phải chịu.
      "{\"inputTokens\": 9007199254740993}",
    ],
    [
      "model quá dài",
      JSON.stringify({ model: "x".repeat(201), inputTokens: 1 }),
    ],
    [
      "model chứa ký tự điều khiển",
      JSON.stringify({ model: "m\u0007del", inputTokens: 1 }),
    ],
    [
      "model không phải chuỗi",
      JSON.stringify({ model: 42, inputTokens: 1 }),
    ],
  ])("sai dạng (%s) → null", (_label, text) => {
    expect(parseAgentUsageFile(text)).toBeNull();
  });
});
