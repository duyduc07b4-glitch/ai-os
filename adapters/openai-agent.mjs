#!/usr/bin/env node
// BỘ CHUYỂN API cho ai-os — một "lệnh agent" đóng gói sẵn để cắm AI
// thật vào ai-os mà KHÔNG cần CLI agent nào: script Node thuần
// (không phụ thuộc ngoài) này nhận prompt (qua stdin, hoặc qua tham
// số vị trí khi cấu hình dùng mẫu "{prompt}"), gọi một endpoint
// chat tương thích OpenAI (POST /chat/completions), và in câu trả
// lời của model ra stdout — đúng hợp đồng một lệnh agent của ai-os
// (prompt vào, văn bản ra, mã thoát 0 = thành công).
//
// KHOÁ API — kỷ luật không nhượng bộ:
// - Khoá CHỈ được đọc từ biến môi trường (mặc định tên biến là
//   AIOS_AGENT_API_KEY; đổi bằng cờ --key-env <TÊN_BIẾN>). Script
//   KHÔNG nhận khoá qua tham số dòng lệnh và KHÔNG đọc file cấu
//   hình nào — khoá vì thế không nằm trong config.json của ai-os,
//   không nằm trong dòng lệnh (danh sách tiến trình), và mọi thông
//   điệp lỗi đều đi qua hàm gột: khoá có lỡ xuất hiện trong văn bản
//   nào script sắp in cũng bị thay bằng "***" trước khi in.
// - Để khoá tới được script khi chạy dưới ai-os, chủ khai tên biến
//   trong "agentWorker.envPassthrough" của config.json và đặt biến
//   đó trong môi trường của tiến trình ai-os (xem README, mục
//   "Agent workers").
//
// SỐ TOKEN — kênh phụ AIOS_USAGE_FILE (cải tiến 30):
// - Trường `usage` của phản hồi API (prompt_tokens/completion_
//   tokens) là dữ kiện thật quý giá cho sổ sách của ai-os, nhưng
//   stdout của script là ĐẦU RA CỦA VIỆC (còn là nguyên liệu cho
//   ngữ cảnh phụ thuộc + thu hoạch bộ nhớ) nên usage TUYỆT ĐỐI
//   không được in ra đó. Thay vào đó: khi biến môi trường
//   AIOS_USAGE_FILE được đặt (ai-os AgentWorker đặt cho mọi lần
//   chạy agent; giá trị chỉ là TÊN FILE hiểu theo thư mục làm
//   việc của lần chạy — thư mục riêng của việc ở mọi backend
//   sandbox), script ghi vào file đó một JSON nhỏ
//   {model, inputTokens, outputTokens} — và chỉ khi phản hồi có
//   ít nhất một số token hợp lệ; API không trả usage thì không
//   ghi file nào. Ghi file là việc phụ TỐT-NHẤT-CÓ-THỂ: lỗi ghi
//   (đường dẫn không ghi được...) bị nuốt lặng lẽ, câu trả lời
//   vẫn in và mã thoát vẫn 0 — usage không bao giờ được phép làm
//   hỏng một lần chạy thành công.
//
// Cách dùng:
//   node adapters/openai-agent.mjs --url <endpoint> --model <model> \
//     [--key-env <TÊN_BIẾN>] [--system <văn bản>] [--timeout <giây>]
//   URL và model cũng đặt được qua biến môi trường AIOS_AGENT_API_URL
//   / AIOS_AGENT_MODEL (cờ thắng biến môi trường).
//
// Mã thoát: 0 = có câu trả lời; 2 = thiếu cấu hình (khoá/URL/model);
// 1 = gọi API hỏng (mạng, timeout, HTTP khác 2xx, phản hồi sai dạng).

import { writeFileSync } from "node:fs";

const DEFAULT_KEY_ENV = "AIOS_AGENT_API_KEY";
const DEFAULT_TIMEOUT_SECONDS = 120;

/** Tên biến môi trường mang đường dẫn file kênh phụ usage (xem đầu file). */
const USAGE_FILE_ENV = "AIOS_USAGE_FILE";

/**
 * Ghi số token thật của lần gọi vào file kênh phụ khi ai-os xin
 * (biến AIOS_USAGE_FILE được đặt): map prompt_tokens →
 * inputTokens, completion_tokens → outputTokens theo đúng tên
 * trường WorkerUsage của ai-os; model lấy từ phản hồi, thiếu thì
 * lùi về model đã cấu hình. Chỉ ghi khi có ÍT NHẤT MỘT số token
 * hợp lệ (số nguyên ≥ 0) — phản hồi không có usage thì không ghi
 * file nào, để phía ai-os hiểu là "không đo được" thay vì nhận
 * một file rỗng nghĩa. Mọi lỗi đều bị nuốt: đây là kênh báo cáo
 * phụ, không bao giờ được làm hỏng lần chạy.
 */
function writeUsageFile(payload, configuredModel) {
  const usagePath = process.env[USAGE_FILE_ENV];
  if (typeof usagePath !== "string" || usagePath.length === 0) {
    return;
  }
  const rawUsage = payload?.usage;
  const validCount = (value) =>
    typeof value === "number" && Number.isInteger(value) && value >= 0
      ? value
      : null;
  const inputTokens = validCount(rawUsage?.prompt_tokens);
  const outputTokens = validCount(rawUsage?.completion_tokens);
  if (inputTokens === null && outputTokens === null) {
    return;
  }
  const model =
    typeof payload?.model === "string" && payload.model.length > 0
      ? payload.model
      : configuredModel;
  const record = { model };
  if (inputTokens !== null) {
    record.inputTokens = inputTokens;
  }
  if (outputTokens !== null) {
    record.outputTokens = outputTokens;
  }
  try {
    writeFileSync(usagePath, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // Nuốt lặng lẽ — xem kỷ luật ở đầu hàm.
  }
}

function parseArgs(argv) {
  const parsed = {
    url: null,
    model: null,
    keyEnv: DEFAULT_KEY_ENV,
    system: null,
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    promptArg: null,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const takeValue = (flag) => {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error(`Cờ ${flag} cần một giá trị đi kèm.`);
      }
      i += 1;
      return value;
    };
    if (arg === "--url") {
      parsed.url = takeValue("--url");
    } else if (arg === "--model") {
      parsed.model = takeValue("--model");
    } else if (arg === "--key-env") {
      parsed.keyEnv = takeValue("--key-env");
    } else if (arg === "--system") {
      parsed.system = takeValue("--system");
    } else if (arg === "--timeout") {
      const raw = takeValue("--timeout");
      const seconds = Number(raw);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        throw new Error(
          `Cờ --timeout cần một số giây > 0 — giá trị hiện tại: ${JSON.stringify(raw)}.`,
        );
      }
      parsed.timeoutSeconds = seconds;
    } else if (arg.startsWith("--")) {
      throw new Error(`Cờ lạ không được hỗ trợ: ${arg}.`);
    } else {
      positional.push(arg);
    }
  }
  // Prompt qua tham số vị trí: ai-os thay "{prompt}" bằng ĐÚNG một
  // phần tử argv, nên tối đa một tham số vị trí là hợp lệ.
  if (positional.length > 1) {
    throw new Error(
      "Chỉ nhận tối đa MỘT tham số vị trí (prompt). Prompt dài/nhiều từ hãy để ai-os truyền qua stdin (mẫu tham số không có \"{prompt}\").",
    );
  }
  parsed.promptArg = positional[0] ?? null;
  return parsed;
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(
      `Bộ chuyển API: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 2;
    return;
  }

  const url = parsed.url ?? process.env.AIOS_AGENT_API_URL ?? null;
  const model = parsed.model ?? process.env.AIOS_AGENT_MODEL ?? null;
  const apiKey = process.env[parsed.keyEnv];

  // Hàm gột khoá khỏi mọi văn bản sắp in — phòng cả trường hợp máy
  // chủ API dội lại khoá trong thân lỗi. Không có khoá thì gột là
  // phép đồng nhất.
  const scrub = (text) =>
    typeof apiKey === "string" && apiKey.length > 0
      ? text.split(apiKey).join("***")
      : text;
  const fail = (code, message) => {
    console.error(scrub(`Bộ chuyển API: ${message}`));
    process.exitCode = code;
  };

  if (!url) {
    fail(
      2,
      "thiếu endpoint API — truyền --url <endpoint> hoặc đặt biến môi trường AIOS_AGENT_API_URL.",
    );
    return;
  }
  if (!model) {
    fail(
      2,
      "thiếu tên model — truyền --model <model> hoặc đặt biến môi trường AIOS_AGENT_MODEL.",
    );
    return;
  }
  if (typeof apiKey !== "string" || apiKey.length === 0) {
    fail(
      2,
      `thiếu khoá API — biến môi trường ${parsed.keyEnv} chưa được đặt (khoá chỉ đọc từ biến môi trường, không đọc từ file cấu hình). Khi chạy dưới ai-os: đặt biến này trong môi trường của tiến trình ai-os và khai "${parsed.keyEnv}" trong agentWorker.envPassthrough của config.json.`,
    );
    return;
  }

  const prompt = parsed.promptArg ?? (await readStdin());
  if (prompt.trim().length === 0) {
    fail(
      2,
      "prompt rỗng — không có gì để hỏi model (stdin trống và không có tham số vị trí).",
    );
    return;
  }

  const messages = [];
  if (parsed.system) {
    messages.push({ role: "system", content: parsed.system });
  }
  messages.push({ role: "user", content: prompt });

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model, messages }),
      signal: AbortSignal.timeout(parsed.timeoutSeconds * 1000),
    });
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      fail(
        1,
        `quá thời gian chờ ${parsed.timeoutSeconds} giây — endpoint không trả lời kịp.`,
      );
      return;
    }
    fail(
      1,
      `không gọi được endpoint (${err instanceof Error ? err.message : String(err)}). Kiểm tra mạng của hộp chạy việc: việc agent chỉ có mạng khi chủ bật "agentAllowNetwork" trong config.json.`,
    );
    return;
  }

  const bodyText = await response.text();
  if (!response.ok) {
    fail(
      1,
      `endpoint trả HTTP ${response.status}: ${bodyText.slice(0, 300)}`,
    );
    return;
  }
  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    fail(1, "endpoint trả về nội dung không phải JSON hợp lệ.");
    return;
  }
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    fail(
      1,
      "phản hồi JSON không có choices[0].message.content dạng chuỗi — endpoint có thể không tương thích định dạng chat completions.",
    );
    return;
  }
  // Kênh phụ usage (cải tiến 30): ghi số token vào file AIOS_USAGE_FILE
  // NẾU ai-os xin — không bao giờ in ra stdout/stderr, lỗi ghi bị nuốt.
  writeUsageFile(payload, model);
  process.stdout.write(content.endsWith("\n") ? content : `${content}\n`);
}

await main();
