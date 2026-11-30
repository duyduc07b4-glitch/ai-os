// Test cho BỘ CHUYỂN API adapters/openai-agent.mjs (cải tiến 22) —
// chạy script THẬT bằng tiến trình con Node, gọi vào một máy chủ
// HTTP CỤC BỘ giả lập đúng định dạng chat completions tương thích
// OpenAI (ghi lại request nhận được). Không có khoá API thật nào ở
// đây: khoá dùng trong test là chuỗi giả đặt qua biến môi trường
// của tiến trình con, đúng cách chủ sẽ làm với khoá thật của mình.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

const ADAPTER_PATH = fileURLToPath(
  new URL("../../adapters/openai-agent.mjs", import.meta.url),
);

const FAKE_KEY = "khoa-gia-dung-trong-test";

interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | null;
  body: string;
}

type Responder = (
  req: RecordedRequest,
) => { status: number; body: string } | Promise<{ status: number; body: string }>;

let server: Server;
let baseUrl: string;
let recorded: RecordedRequest[];
let responder: Responder;

function defaultResponder(): { status: number; body: string } {
  return {
    status: 200,
    body: JSON.stringify({
      id: "chatcmpl-fake",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Câu trả lời giả lập." },
          finish_reason: "stop",
        },
      ],
    }),
  };
}

beforeAll(async () => {
  recorded = [];
  responder = defaultResponder;
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const entry: RecordedRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization ?? null,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      recorded.push(entry);
      void (async () => {
        const out = await responder(entry);
        res.writeHead(out.status, { "Content-Type": "application/json" });
        res.end(out.body);
      })();
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

beforeEach(() => {
  recorded = [];
  responder = defaultResponder;
});

function runAdapter(
  args: string[],
  env: NodeJS.ProcessEnv,
  stdinText: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [ADAPTER_PATH, ...args], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdinText, "utf8");
  });
}

const ENDPOINT_ARGS = () => [
  "--url",
  `${baseUrl}/v1/chat/completions`,
  "--model",
  "fake-model",
];

describe("adapters/openai-agent.mjs — bộ chuyển API tương thích OpenAI", () => {
  it("prompt qua stdin: dựng request đúng định dạng, khoá đi qua header, in câu trả lời ra stdout", async () => {
    const result = await runAdapter(
      ENDPOINT_ARGS(),
      { AIOS_AGENT_API_KEY: FAKE_KEY },
      "Hãy tóm tắt tài liệu",
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("Câu trả lời giả lập.\n");
    expect(recorded).toHaveLength(1);
    const req = recorded[0];
    expect(req?.method).toBe("POST");
    expect(req?.url).toBe("/v1/chat/completions");
    expect(req?.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(JSON.parse(req?.body ?? "{}")).toEqual({
      model: "fake-model",
      messages: [{ role: "user", content: "Hãy tóm tắt tài liệu" }],
    });
    // Khoá không được in ra bất cứ đâu.
    expect(result.stdout).not.toContain(FAKE_KEY);
    expect(result.stderr).not.toContain(FAKE_KEY);
  });

  it("prompt qua tham số vị trí (đường mẫu {prompt} của ai-os): stdin trống vẫn chạy đúng", async () => {
    const result = await runAdapter(
      [...ENDPOINT_ARGS(), "prompt qua tham số"],
      { AIOS_AGENT_API_KEY: FAKE_KEY },
      "",
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(recorded[0]?.body ?? "{}")).toEqual({
      model: "fake-model",
      messages: [{ role: "user", content: "prompt qua tham số" }],
    });
  });

  it("--key-env đổi tên biến chứa khoá: đọc đúng biến chủ chỉ định", async () => {
    const result = await runAdapter(
      [...ENDPOINT_ARGS(), "--key-env", "KHOA_TUY_CHON"],
      { KHOA_TUY_CHON: "khoa-tu-bien-khac" },
      "prompt",
    );
    expect(result.code).toBe(0);
    expect(recorded[0]?.authorization).toBe("Bearer khoa-tu-bien-khac");
  });

  it("thiếu khoá: thoát 2, thông điệp sạch nêu tên biến, không gọi API", async () => {
    const result = await runAdapter(ENDPOINT_ARGS(), {}, "prompt");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("AIOS_AGENT_API_KEY");
    expect(result.stdout).toBe("");
    expect(recorded).toHaveLength(0);
  });

  it("thiếu URL/model: thoát 2 với thông điệp rõ, không gọi API", async () => {
    const result = await runAdapter(
      [],
      { AIOS_AGENT_API_KEY: FAKE_KEY },
      "prompt",
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--url");
    expect(recorded).toHaveLength(0);
  });

  it("HTTP 500: thoát 1, thông điệp có HTTP 500, và khoá bị gột kể cả khi máy chủ dội lại khoá trong thân lỗi", async () => {
    responder = (req) => ({
      status: 500,
      body: `lỗi nội bộ, đã nhận header: ${req.authorization ?? ""}`,
    });
    const result = await runAdapter(
      ENDPOINT_ARGS(),
      { AIOS_AGENT_API_KEY: FAKE_KEY },
      "prompt",
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("HTTP 500");
    expect(result.stderr).not.toContain(FAKE_KEY);
    expect(result.stdout).toBe("");
  });

  it("phản hồi 200 nhưng sai dạng chat completions: thoát 1 sạch", async () => {
    responder = () => ({ status: 200, body: JSON.stringify({ ok: true }) });
    const result = await runAdapter(
      ENDPOINT_ARGS(),
      { AIOS_AGENT_API_KEY: FAKE_KEY },
      "prompt",
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("choices[0].message.content");
  });

  // KÊNH PHỤ USAGE (cải tiến 30): số token của phản hồi phải về tay
  // ai-os qua file AIOS_USAGE_FILE — KHÔNG qua stdout (stdout là đầu
  // ra của việc).
  it("AIOS_USAGE_FILE + phản hồi có usage: ghi file JSON map đúng prompt_tokens/completion_tokens, stdout sạch", async () => {
    responder = () => ({
      status: 200,
      body: JSON.stringify({
        id: "chatcmpl-fake",
        model: "fake-model-resp",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Câu trả lời giả lập." },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 111, completion_tokens: 77, total_tokens: 188 },
      }),
    });
    const dir = await mkdtemp(join(tmpdir(), "ai-os-adapter-usage-"));
    const usagePath = join(dir, ".aios-usage.json");
    const result = await runAdapter(
      ENDPOINT_ARGS(),
      { AIOS_AGENT_API_KEY: FAKE_KEY, AIOS_USAGE_FILE: usagePath },
      "prompt có usage",
    );
    expect(result.code).toBe(0);
    // Đầu ra của việc vẫn chỉ là câu trả lời — không rò usage.
    expect(result.stdout).toBe("Câu trả lời giả lập.\n");
    expect(result.stdout).not.toContain("prompt_tokens");
    expect(result.stdout).not.toContain("inputTokens");
    const written = JSON.parse(await readFile(usagePath, "utf8")) as unknown;
    expect(written).toEqual({
      model: "fake-model-resp",
      inputTokens: 111,
      outputTokens: 77,
    });
  });

  it("phản hồi KHÔNG có usage: không ghi file nào, vẫn thoát 0", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-os-adapter-usage-"));
    const usagePath = join(dir, ".aios-usage.json");
    const result = await runAdapter(
      ENDPOINT_ARGS(),
      { AIOS_AGENT_API_KEY: FAKE_KEY, AIOS_USAGE_FILE: usagePath },
      "prompt không usage",
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("Câu trả lời giả lập.\n");
    await expect(stat(usagePath)).rejects.toThrow();
  });

  it("phản hồi có usage nhưng thiếu model: model trong file lùi về model đã cấu hình", async () => {
    responder = () => ({
      status: 200,
      body: JSON.stringify({
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Trả lời." },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 6 },
      }),
    });
    const dir = await mkdtemp(join(tmpdir(), "ai-os-adapter-usage-"));
    const usagePath = join(dir, ".aios-usage.json");
    const result = await runAdapter(
      ENDPOINT_ARGS(),
      { AIOS_AGENT_API_KEY: FAKE_KEY, AIOS_USAGE_FILE: usagePath },
      "prompt",
    );
    expect(result.code).toBe(0);
    const written = JSON.parse(await readFile(usagePath, "utf8")) as unknown;
    expect(written).toEqual({
      model: "fake-model",
      inputTokens: 5,
      outputTokens: 6,
    });
  });

  it("AIOS_USAGE_FILE trỏ vào đường không ghi được: lỗi ghi bị nuốt, vẫn thoát 0 và in câu trả lời", async () => {
    responder = () => ({
      status: 200,
      body: JSON.stringify({
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Trả lời." },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 6 },
      }),
    });
    const result = await runAdapter(
      ENDPOINT_ARGS(),
      {
        AIOS_AGENT_API_KEY: FAKE_KEY,
        AIOS_USAGE_FILE: join(
          tmpdir(),
          "ai-os-thu-muc-khong-ton-tai-xyz",
          ".aios-usage.json",
        ),
      },
      "prompt",
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("Trả lời.\n");
  });
});
