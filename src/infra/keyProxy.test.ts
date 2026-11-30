// Test cho PROXY GIẤU KHOÁ (cải tiến 26): proxy cục bộ ở
// infra/keyProxy.ts + đường cắm vào worker agent. Không có khoá
// thật nào ở đây — "khoá thật" của test là một chuỗi GIẢ rõ ràng
// đặt qua biến môi trường của tiến trình test, đúng cách chủ sẽ
// làm với khoá thật của mình. Upstream là một máy chủ HTTP cục bộ
// giả lập API tương thích OpenAI, ghi lại mọi request nhận được
// (mẫu test của cải tiến 22 trong agentAdapter.test.ts).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJob, type Job } from "../domain/job.js";
import { Kernel } from "../domain/kernel.js";
import { defaultPolicyConfig } from "../domain/policy.js";
import {
  AgentWorker,
  type AgentWorkerConfig,
} from "./agentWorker.js";
import { FileArtifactInventory } from "./fileArtifactInventory.js";
import { FileDataLock } from "./fileDataLock.js";
import { FileJobStore } from "./fileJobStore.js";
import { FileJournal } from "./fileJournal.js";
import { FileStopSignal } from "./fileStopSignal.js";
import {
  generateProxyPlaceholder,
  startKeyProxy,
  type RunningKeyProxy,
} from "./keyProxy.js";
import { sleep } from "./scheduler.js";
import { Sha256Hasher } from "./sha256Hasher.js";
import { systemClock, uuidGen } from "./system.js";
import { SandboxWorkerEnvironment } from "./workerEnvironment.js";

/** "Khoá API thật" CỦA TEST — chuỗi giả rõ ràng, không phải khoá nào có thật. */
const FAKE_REAL_KEY = "sk-test-FAKE-khoa-that-gia-chi-dung-trong-test";
const KEY_ENV = "AIOS_AGENT_API_KEY";
const URL_ENV = "AIOS_AGENT_API_URL";

interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | null;
  body: string;
}

let server: Server;
let upstreamBase: string;
let recorded: RecordedRequest[];

beforeAll(async () => {
  recorded = [];
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      recorded.push({
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization ?? null,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-fake",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Câu trả lời giả lập." },
              finish_reason: "stop",
            },
          ],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  upstreamBase = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

beforeEach(() => {
  recorded = [];
});

describe("startKeyProxy — proxy giấu khoá cục bộ", () => {
  let proxy: RunningKeyProxy;
  const PLACEHOLDER = "aios-proxy-token-giu-cho-cua-test";

  beforeEach(async () => {
    proxy = await startKeyProxy({
      upstream: upstreamBase,
      realKey: FAKE_REAL_KEY,
      placeholder: PLACEHOLDER,
      port: 0,
    });
  });

  afterEach(async () => {
    await proxy.close();
  });

  it("chỉ bind loopback và cổng là cổng hệ điều hành đã chọn", () => {
    expect(proxy.url.startsWith("http://127.0.0.1:")).toBe(true);
    expect(proxy.port).toBeGreaterThan(0);
  });

  it("token giữ chỗ đúng → chuyển tiếp nguyên vẹn và THAY khoá thật vào header Authorization", async () => {
    const response = await fetch(
      `${proxy.url}/v1/chat/completions?stream=false`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${PLACEHOLDER}`,
        },
        body: JSON.stringify({
          model: "fake-model",
          messages: [{ role: "user", content: "xin chào" }],
        }),
      },
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      choices: { message: { content: string } }[];
    };
    expect(payload.choices[0]?.message.content).toBe("Câu trả lời giả lập.");
    // Upstream nhận đúng request gốc — trừ Authorization đã là khoá thật:
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.method).toBe("POST");
    expect(recorded[0]?.url).toBe("/v1/chat/completions?stream=false");
    expect(recorded[0]?.authorization).toBe(`Bearer ${FAKE_REAL_KEY}`);
    expect(JSON.parse(recorded[0]?.body ?? "{}")).toEqual({
      model: "fake-model",
      messages: [{ role: "user", content: "xin chào" }],
    });
  });

  it("token giữ chỗ SAI → 401 tại proxy, upstream không nhận được gì", async () => {
    const response = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: "Bearer token-sai-khong-khop" },
      body: "{}",
    });
    expect(response.status).toBe(401);
    const text = await response.text();
    expect(text).not.toContain(FAKE_REAL_KEY);
    expect(recorded).toHaveLength(0);
  });

  it("thiếu hẳn header Authorization → 401, upstream không nhận được gì", async () => {
    const response = await fetch(`${proxy.url}/v1/models`);
    expect(response.status).toBe(401);
    expect(recorded).toHaveLength(0);
  });

  it("generateProxyPlaceholder: có tiền tố nhận diện và mỗi lần sinh một token khác nhau", () => {
    const a = generateProxyPlaceholder();
    const b = generateProxyPlaceholder();
    expect(a.startsWith("aios-proxy-")).toBe(true);
    expect(a).not.toBe(b);
    expect(a).not.toContain(FAKE_REAL_KEY);
  });
});

// Agent giả lập đóng vai bộ chuyển API: đọc URL + khoá từ môi trường
// (đúng hợp đồng adapters/openai-agent.mjs), gọi endpoint, in ra
// khoá nó THẤY và trạng thái HTTP — nhờ vậy test đọc được từ phía
// agent: nó cầm token giữ chỗ hay khoá thật.
const API_AGENT_SCRIPT = [
  "(async () => {",
  "  const url = process.env.AIOS_AGENT_API_URL;",
  "  const key = process.env.AIOS_AGENT_API_KEY;",
  "  const res = await fetch(url + '/v1/chat/completions', {",
  "    method: 'POST',",
  "    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },",
  "    body: JSON.stringify({ model: 'fake-model', messages: [{ role: 'user', content: 'xin chào' }] }),",
  "  });",
  "  const text = await res.text();",
  "  console.log('KEY-SEEN=' + key);",
  "  console.log('STATUS=' + res.status);",
  "  console.log('BODY=' + text);",
  "})().catch((e) => { console.error('agent lỗi: ' + e.message); process.exit(1); });",
].join("\n");

// Biến thể bất hợp tác: bỏ qua khoá trong môi trường, tự gửi một
// token sai — proxy phải chặn ở cổng, upstream không được thấy gì.
const WRONG_TOKEN_AGENT_SCRIPT = API_AGENT_SCRIPT.replace(
  "Authorization: 'Bearer ' + key",
  "Authorization: 'Bearer token-agent-tu-che-sai'",
);

function agentJob(prompt: string): Job {
  return createJob({
    id: "job-agent-proxy-1",
    title: "Việc agent qua proxy",
    kind: "agent",
    commandLine: prompt,
    cost: 1,
    createdAt: "2026-11-30T00:00:00.000Z",
  });
}

describe("AgentWorker — proxy giấu khoá cắm vào lần chạy (cải tiến 26)", () => {
  let sandboxRoot: string;

  beforeEach(async () => {
    sandboxRoot = await mkdtemp(join(tmpdir(), "ai-os-key-proxy-test-"));
  });

  afterEach(async () => {
    await rm(sandboxRoot, { recursive: true, force: true });
  });

  const PARENT_ENV: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    [KEY_ENV]: FAKE_REAL_KEY,
  };

  function makeWorker(
    config: AgentWorkerConfig,
    parentEnv: NodeJS.ProcessEnv = PARENT_ENV,
  ): AgentWorker {
    return new AgentWorker(config, 5000, {
      environment: new SandboxWorkerEnvironment(sandboxRoot, parentEnv),
      memoryLimitMb: 0,
      parentEnv,
    });
  }

  // Cấu hình proxy dựng bằng HÀM (gọi lúc test chạy, sau beforeAll)
  // vì upstreamBase chỉ có sau khi máy chủ stub đã lắng nghe — dựng
  // hằng ở thân describe là upstream còn undefined.
  function proxyConfig(
    script: string = API_AGENT_SCRIPT,
  ): AgentWorkerConfig {
    return {
      command: "node",
      args: ["-e", script],
      envPassthrough: [KEY_ENV],
      keyProxy: {
        enabled: true,
        upstream: upstreamBase,
        keyEnv: KEY_ENV,
        urlEnv: URL_ENV,
        port: 0,
      },
    };
  }

  it(
    "bật proxy: agent chỉ thấy token giữ chỗ, upstream nhận khoá thật, khoá thật không có trong đầu ra hay mô tả lệnh",
    async () => {
      const result = await makeWorker(proxyConfig()).run(
        agentJob("Tóm tắt giúp tôi"),
      );
      expect(result.ok).toBe(true);
      // (a) Phía agent: khoá nó cầm là token giữ chỗ của lần chạy.
      expect(result.output).toContain("KEY-SEEN=aios-proxy-");
      expect(result.output).toContain("STATUS=200");
      expect(result.output).toContain("Câu trả lời giả lập.");
      // (b) Phía upstream: nhận khoá THẬT trong header.
      expect(recorded).toHaveLength(1);
      expect(recorded[0]?.authorization).toBe(`Bearer ${FAKE_REAL_KEY}`);
      // (c) Khoá thật không xuất hiện ở đầu ra của việc lẫn mô tả
      // lệnh mà nhân sẽ ghi vào nhật ký.
      expect(result.output).not.toContain(FAKE_REAL_KEY);
      expect(result.agentCommand ?? "").not.toContain(FAKE_REAL_KEY);
    },
    15_000,
  );

  it(
    "agent gửi token sai → proxy trả 401, upstream không nhận được request nào",
    async () => {
      const result = await makeWorker(
        proxyConfig(WRONG_TOKEN_AGENT_SCRIPT),
      ).run(agentJob("Tóm tắt giúp tôi"));
      expect(result.ok).toBe(true);
      expect(result.output).toContain("STATUS=401");
      expect(recorded).toHaveLength(0);
    },
    15_000,
  );

  it(
    "tắt proxy (không khai keyProxy): hành vi y như cải tiến 22 — agent nhận khoá thật qua envPassthrough và gọi thẳng upstream",
    async () => {
      const parentEnv: NodeJS.ProcessEnv = {
        ...PARENT_ENV,
        [URL_ENV]: upstreamBase,
      };
      const result = await makeWorker(
        {
          command: "node",
          args: ["-e", API_AGENT_SCRIPT],
          envPassthrough: [KEY_ENV, URL_ENV],
        },
        parentEnv,
      ).run(agentJob("Tóm tắt giúp tôi"));
      expect(result.ok).toBe(true);
      expect(result.output).toContain(`KEY-SEEN=${FAKE_REAL_KEY}`);
      expect(result.output).toContain("STATUS=200");
      expect(recorded).toHaveLength(1);
      expect(recorded[0]?.authorization).toBe(`Bearer ${FAKE_REAL_KEY}`);
    },
    15_000,
  );

  it(
    "bật proxy nhưng biến khoá chưa được đặt trong môi trường tiến trình OS → failed rõ lý do, agent không chạy, upstream không nhận gì",
    async () => {
      const parentEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
      };
      const result = await makeWorker(proxyConfig(), parentEnv).run(
        agentJob("Tóm tắt giúp tôi"),
      );
      expect(result.ok).toBe(false);
      expect(result.output).toContain("proxy giấu khoá đang bật");
      expect(result.output).toContain(KEY_ENV);
      expect(recorded).toHaveLength(0);
    },
    15_000,
  );
});

describe("Proxy giấu khoá — quét mọi bề mặt lưu trữ sau một lần chạy qua nhân thật", () => {
  it(
    "khoá thật không xuất hiện trong hồ sơ việc, nhật ký, hay bất cứ file nào dưới thư mục dữ liệu",
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "ai-os-key-proxy-data-"));
      try {
        const parentEnv: NodeJS.ProcessEnv = {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          [KEY_ENV]: FAKE_REAL_KEY,
        };
        // Lắp ráp đúng như main.ts: kho dữ liệu + nhật ký băm chuỗi
        // + khoá thư mục dùng chung, cổng môi trường trên
        // <data>/sandbox, worker agent có proxy bật.
        const dataLock = new FileDataLock(join(dataDir, "LOCK"));
        const store = new FileJobStore(join(dataDir, "queue.json"));
        const journal = new FileJournal(
          join(dataDir, "journal.jsonl"),
          new Sha256Hasher(),
          dataLock,
        );
        const agentWorker = new AgentWorker(
          {
            command: "node",
            args: ["-e", API_AGENT_SCRIPT],
            envPassthrough: [KEY_ENV],
            keyProxy: {
              enabled: true,
              upstream: upstreamBase,
              keyEnv: KEY_ENV,
              urlEnv: URL_ENV,
              port: 0,
            },
          },
          5000,
          {
            environment: new SandboxWorkerEnvironment(
              join(dataDir, "sandbox"),
              parentEnv,
            ),
            memoryLimitMb: 0,
            parentEnv,
          },
        );
        const kernel = new Kernel({
          store,
          journal,
          stopSignal: new FileStopSignal(join(dataDir, "STOP")),
          dataLock,
          artifactInventory: new FileArtifactInventory(
            join(dataDir, "sandbox"),
          ),
          workers: { agent: agentWorker },
          clock: systemClock,
          idGen: uuidGen,
          sleeper: { sleep },
          config: defaultPolicyConfig,
        });

        const job = await kernel.enqueue({
          title: "Việc agent qua proxy giấu khoá",
          kind: "agent",
          commandLine: "Tóm tắt trạng thái nhà máy hôm nay",
        });
        await kernel.runCycle(1);

        const stored = (await store.load()).find((j) => j.id === job.id);
        expect(stored?.status).toBe("done");
        expect(stored?.output).toContain("Câu trả lời giả lập.");
        // Lần chạy thật sự đã đi qua proxy: upstream nhận khoá thật.
        expect(recorded).toHaveLength(1);
        expect(recorded[0]?.authorization).toBe(
          `Bearer ${FAKE_REAL_KEY}`,
        );

        // QUÉT MỌI BỀ MẶT: đọc đệ quy mọi file dưới thư mục dữ liệu
        // (queue.json, journal.jsonl, LOCK, thư mục hộp cát...) và
        // khẳng định khoá thật không nằm ở bất cứ đâu.
        const texts: string[] = [];
        const walk = async (dir: string): Promise<void> => {
          for (const entry of await readdir(dir, {
            withFileTypes: true,
          })) {
            const path = join(dir, entry.name);
            if (entry.isDirectory()) {
              await walk(path);
            } else {
              texts.push(await readFile(path, "utf8"));
            }
          }
        };
        await walk(dataDir);
        const everything = texts.join("\n");
        // Kiểm chứng độ nhạy của phép quét: nhật ký và hồ sơ việc
        // thật sự có nội dung của lần chạy này (sự kiện job.agent
        // mang mô tả lệnh đã che giấu, hồ sơ mang đầu ra của việc).
        expect(everything).toContain("job.agent");
        expect(everything).toContain(job.id);
        expect(everything).toContain("KEY-SEEN=aios-proxy-");
        // Và khoá thật: không ở bất cứ bề mặt nào.
        expect(everything).not.toContain(FAKE_REAL_KEY);
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    },
    20_000,
  );
});
