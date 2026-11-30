// GHI VẾT (tracing) theo quy ước ngữ nghĩa GenAI của
// OpenTelemetry — logic THUẦN ở lớp domain (cải tiến 29): biến
// một lần chạy việc đã kết thúc thành các SPAN (xem TraceSpan ở
// domain/ports.ts) để ghi vào file vết <data>/traces.jsonl qua
// cổng TraceStore. KHÔNG dùng thư viện OTel nào: hình dạng span
// viết tay theo đúng quy ước (tên thao tác, khoá thuộc tính
// gen_ai.*, mã trạng thái STATUS_CODE_*) nên file vết đọc được
// bằng mắt và nạp được vào các công cụ quen thuộc với OTel.
//
// CHỌN TÊN SPAN theo tài liệu OpenTelemetry GenAI semantic
// conventions (quy ước đặt tên span là "{thao tác} {đích}" —
// phần đích chỉ có khi biết tên agent/tool đích danh):
// - Việc AGENT → thao tác "invoke_agent": ai-os đang triệu hồi
//   một agent ngoài để nó làm việc. Đích (tên agent) không có
//   một nguồn tin cậy duy nhất ở tầng nhân (lệnh agent do chủ
//   cấu hình đã được ghi nguyên văn — sau che giấu — ở sự kiện
//   nhật ký job.agent), nên tên span dừng ở đúng thao tác.
// - Việc SHELL/MOCK → thao tác "execute_tool": từ góc nhìn của
//   một hệ GenAI, một dòng lệnh shell ai-os cho chạy chính là
//   một lần THỰC THI CÔNG CỤ — đơn vị việc nguyên tử của OS.
// - BƯỚC KIỂM CHỨNG (cải tiến 27) → span CON "execute_tool"
//   (cùng lý do: nó là một dòng lệnh được thực thi), mang
//   parentSpanId trỏ về span gốc của lần chạy và thuộc tính
//   ai_os.verify = true để phân biệt với span gốc của việc shell.
// Loại span (kind) luôn là "internal": mọi lần chạy đều là tiến
// trình con cục bộ trong hộp của OS — ai-os không tự mình thực
// hiện một lời gọi RPC tới model (lệnh agent ngoài làm việc đó
// ở phía bên kia tiến trình con).
//
// THUỘC TÍNH (khoá theo đúng quy ước GenAI khi có dữ kiện):
// - gen_ai.operation.name: "invoke_agent" | "execute_tool".
// - gen_ai.request.model: CHỈ khi worker tự báo model qua
//   WorkerResult.usage — nhân không đoán model từ dòng lệnh.
// - gen_ai.usage.input_tokens / gen_ai.usage.output_tokens:
//   CHỈ khi worker tự báo số token qua WorkerResult.usage.
//   Từ cải tiến 30, worker agent báo thật qua kênh phụ file
//   AIOS_USAGE_FILE (adapter đóng gói ghi {model, inputTokens,
//   outputTokens} từ trường `usage` của phản hồi API — xem
//   infra/agentWorker.ts); lần chạy nào không có nguồn báo (lệnh
//   agent tuỳ biến không ghi file, agent tự đổi thư mục làm việc
//   trước khi ghi) thì hai thuộc tính này VẮNG — span nói "không
//   đo được" bằng sự vắng mặt, nhân KHÔNG bao giờ ước lượng
//   token từ độ dài văn bản.
// - ai_os.job.id / ai_os.job.kind: việc nào, loại gì (khoá
//   riêng của ai-os cho phần không thuộc quy ước GenAI).
// - ai_os.prompt.chars / ai_os.output.chars: ĐỘ DÀI KÝ TỰ của
//   prompt/dòng lệnh hiệu lực đã giao cho worker và của đầu ra
//   thô — siêu dữ liệu về kích thước, không phải nội dung.
// - ai_os.exit_code (khi tiến trình có mã thoát),
//   ai_os.timed_out = true (khi worker bị giết vì quá trần),
//   ai_os.verify_failed = true trên span gốc (khi việc chạy
//   thành công nhưng kiểm chứng trượt — kết cục hiệu lực là
//   thất bại, trạng thái span vì thế là ERROR).
//
// CONTENT CAPTURE TẮT TUYỆT ĐỐI: quy ước GenAI có các thuộc
// tính nội dung (gen_ai.input.messages, gen_ai.output.messages
// ...) vốn là opt-in — ai-os KHÔNG ghi chúng, cũng không ghi
// prompt/đầu ra/dòng lệnh vào bất kỳ trường nào của span. Vết
// trả lời "việc nào chạy lúc nào, bao lâu, kết cục gì, tốn bao
// nhiêu token" — không trả lời "việc đã nói gì".
import type { Job } from "./job.js";
import type { TraceSpan, WorkerUsage } from "./ports.js";

/** Thao tác GenAI của span việc agent. */
export const GEN_AI_OPERATION_INVOKE_AGENT = "invoke_agent";
/** Thao tác GenAI của span việc shell/mock và span bước kiểm chứng. */
export const GEN_AI_OPERATION_EXECUTE_TOOL = "execute_tool";

/** Khoá thuộc tính id việc — cổng lọc vết theo việc (Kernel.tracesForJob) và bộ tổng hợp token dùng chung khoá này. */
export const AI_OS_JOB_ID_ATTRIBUTE = "ai_os.job.id";

/**
 * Dịch một mốc thời gian ISO (đồng hồ của OS) sang nano-giây từ
 * epoch DẠNG CHUỖI — đúng cách OTLP/JSON mã hoá trường int64
 * startTimeUnixNano/endTimeUnixNano. Đồng hồ của OS chính xác
 * tới mili-giây nên phần nano luôn tận cùng bằng 6 số 0 — ghi
 * đúng sự thật đó thay vì bịa độ chính xác nano.
 */
export function isoToUnixNano(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return "0";
  }
  return (BigInt(ms) * 1_000_000n).toString();
}

/**
 * Thời lượng của một span (mili-giây) tính từ hai mốc nano của
 * nó; null khi mốc không đọc được. Đây là con số lệnh `trace`
 * in ra — tính từ chính dữ kiện trong file vết, không lệ thuộc
 * sổ công sức của nhật ký.
 */
export function spanDurationMs(span: TraceSpan): number | null {
  try {
    const start = BigInt(span.startTimeUnixNano);
    const end = BigInt(span.endTimeUnixNano);
    if (end < start) {
      return null;
    }
    return Number((end - start) / 1_000_000n);
  } catch {
    return null;
  }
}

/**
 * Băm mở rộng FNV-1a 64-bit lặp theo vòng: biến một HẠT GIỐNG
 * chuỗi (định danh của lần chạy) thành dãy hex có độ dài tuỳ ý.
 * Đây là bộ sinh ID, KHÔNG phải băm mật mã: id vết/span chỉ cần
 * DUY NHẤT và đúng định dạng hex của OTel (traceId 32 ký tự,
 * spanId 16 ký tự), không cần không-đoán-được — vết không phải
 * bí mật và file vết nằm trong thư mục dữ liệu của chủ. Hạt
 * giống của nhân gồm id việc + mốc bắt đầu + số lần đã thử lại,
 * nên hai lần chạy khác nhau (kể cả thử lại của cùng một việc)
 * luôn cho id khác nhau, và cùng một lần chạy luôn cho cùng id.
 */
function expandSeedToHex(seed: string, hexLength: number): string {
  let output = "";
  let round = 0;
  while (output.length < hexLength) {
    let hash = 0xcbf29ce484222325n;
    const text = `${seed}#${round}`;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= BigInt(text.charCodeAt(i));
      hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    output += hash.toString(16).padStart(16, "0");
    round += 1;
  }
  return output.slice(0, hexLength);
}

/** Id vết (32 ký tự hex thường) suy từ hạt giống định danh lần chạy. */
export function deriveTraceId(seed: string): string {
  return expandSeedToHex(seed, 32);
}

/** Id span (16 ký tự hex thường) suy từ hạt giống định danh lần chạy + vai của span. */
export function deriveSpanId(seed: string): string {
  return expandSeedToHex(seed, 16);
}

/** Kết cục hiệu lực của một lần chạy, ở mức span cần biết. */
export interface RunSpanInput {
  /** Việc đã chạy (chỉ dùng id + kind — span không mang tiêu đề/prompt/dòng lệnh). */
  job: Pick<Job, "id" | "kind">;
  /** Mốc bắt đầu lần chạy (ISO, đồng hồ OS — trường startedAt của hồ sơ đang chạy). */
  startedAt: string;
  /** Mốc kết thúc lần chạy (ISO — trường finishedAt của hồ sơ đã kết thúc). */
  finishedAt: string;
  /**
   * Kết cục HIỆU LỰC: true = lần chạy tính là "done" (gồm cả
   * kiểm chứng đạt khi có), false = tính là "failed" (việc
   * hỏng, quá trần, hoặc kiểm chứng trượt).
   */
  ok: boolean;
  /** true = worker bị giết vì quá trần thời gian (sự kiện job.timeout). */
  timedOut: boolean;
  /** true = việc chạy thành công nhưng lệnh kiểm chứng trượt (sự kiện job.verify_failed). */
  verifyFailed: boolean;
  /** Mã thoát của tiến trình việc; null khi chết vì tín hiệu/chưa chạy. */
  exitCode: number | null;
  /** Số token + model worker tự báo về (WorkerResult.usage); null/vắng = không đo được. */
  usage?: WorkerUsage | null;
  /** Độ dài KÝ TỰ của prompt/dòng lệnh HIỆU LỰC đã giao cho worker (sau mọi tiêm ngữ cảnh). */
  promptChars: number;
  /** Độ dài KÝ TỰ của đầu ra THÔ toàn bộ của lần chạy (trước cắt ngắn của hồ sơ). */
  outputChars: number;
  /**
   * Bước kiểm chứng của lần chạy này (cải tiến 27) khi nó đã
   * thật sự chạy: mốc bắt đầu/kết thúc nhân đo quanh lời gọi bộ
   * chạy kiểm chứng + kết cục của nó. null = lần chạy không có
   * bước kiểm chứng (việc không đặt lệnh, hoặc việc hỏng trước
   * khi tới bước đó) → không có span con.
   */
  verify?: {
    startedAt: string;
    finishedAt: string;
    ok: boolean;
    exitCode: number | null;
  } | null;
  /** Hạt giống định danh lần chạy để suy id vết/span (nhân truyền id việc + mốc bắt đầu + số lần thử). */
  seed: string;
}

/** Số token hợp lệ để ghi thuộc tính: số nguyên hữu hạn ≥ 0; ngoài ra coi như không đo được. */
function validTokenCount(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.round(value);
}

/**
 * Dựng các SPAN của MỘT lần chạy việc: một span gốc cho chính
 * lần chạy, cộng một span con cho bước kiểm chứng khi nó đã
 * chạy. Thuần dữ liệu — nhân gọi hàm này lúc lần chạy kết thúc
 * rồi ghi từng span qua cổng TraceStore.
 */
export function buildRunSpans(input: RunSpanInput): TraceSpan[] {
  const operation =
    input.job.kind === "agent"
      ? GEN_AI_OPERATION_INVOKE_AGENT
      : GEN_AI_OPERATION_EXECUTE_TOOL;
  const traceId = deriveTraceId(input.seed);
  const rootSpanId = deriveSpanId(`${input.seed}|root`);

  const attributes: TraceSpan["attributes"] = {
    "gen_ai.operation.name": operation,
    [AI_OS_JOB_ID_ATTRIBUTE]: input.job.id,
    "ai_os.job.kind": input.job.kind,
    "ai_os.prompt.chars": input.promptChars,
    "ai_os.output.chars": input.outputChars,
  };
  if (input.exitCode !== null) {
    attributes["ai_os.exit_code"] = input.exitCode;
  }
  if (input.timedOut) {
    attributes["ai_os.timed_out"] = true;
  }
  if (input.verifyFailed) {
    attributes["ai_os.verify_failed"] = true;
  }
  // Token + model: CHỈ từ báo cáo cấu trúc của worker
  // (WorkerResult.usage) — vắng nguồn tin cậy thì vắng thuộc
  // tính, không ước lượng (xem đầu file).
  const model =
    typeof input.usage?.model === "string" && input.usage.model.length > 0
      ? input.usage.model
      : null;
  if (model !== null) {
    attributes["gen_ai.request.model"] = model;
  }
  const inputTokens = validTokenCount(input.usage?.inputTokens);
  if (inputTokens !== null) {
    attributes["gen_ai.usage.input_tokens"] = inputTokens;
  }
  const outputTokens = validTokenCount(input.usage?.outputTokens);
  if (outputTokens !== null) {
    attributes["gen_ai.usage.output_tokens"] = outputTokens;
  }

  const spans: TraceSpan[] = [
    {
      traceId,
      spanId: rootSpanId,
      name: operation,
      kind: "internal",
      startTimeUnixNano: isoToUnixNano(input.startedAt),
      endTimeUnixNano: isoToUnixNano(input.finishedAt),
      attributes,
      status: { code: input.ok ? "STATUS_CODE_OK" : "STATUS_CODE_ERROR" },
    },
  ];

  if (input.verify) {
    const verifyAttributes: TraceSpan["attributes"] = {
      "gen_ai.operation.name": GEN_AI_OPERATION_EXECUTE_TOOL,
      [AI_OS_JOB_ID_ATTRIBUTE]: input.job.id,
      "ai_os.verify": true,
    };
    if (input.verify.exitCode !== null) {
      verifyAttributes["ai_os.exit_code"] = input.verify.exitCode;
    }
    spans.push({
      traceId,
      spanId: deriveSpanId(`${input.seed}|verify`),
      parentSpanId: rootSpanId,
      name: GEN_AI_OPERATION_EXECUTE_TOOL,
      kind: "internal",
      startTimeUnixNano: isoToUnixNano(input.verify.startedAt),
      endTimeUnixNano: isoToUnixNano(input.verify.finishedAt),
      attributes: verifyAttributes,
      status: {
        code: input.verify.ok ? "STATUS_CODE_OK" : "STATUS_CODE_ERROR",
      },
    });
  }
  return spans;
}

/** Tổng token của MỘT việc qua mọi vết của nó — chỉ tính trên span GỐC có báo số. */
export interface JobTraceUsage {
  jobId: string;
  /** Tổng số lần chạy có span gốc trong file vết. */
  runs: number;
  /** Số lần chạy mà worker CÓ báo ít nhất một chiều token (vào hoặc ra). */
  runsWithUsage: number;
  /** Tổng token đầu vào trên các lần chạy có báo (lần không báo đóng góp 0 — và bị đếm riêng ở runsWithUsage). */
  inputTokens: number;
  /** Tổng token đầu ra trên các lần chạy có báo. */
  outputTokens: number;
}

export interface TraceUsageSummary {
  /** Theo từng việc, sắp xếp theo jobId cho ổn định. */
  jobs: JobTraceUsage[];
  totals: {
    runs: number;
    runsWithUsage: number;
    inputTokens: number;
    outputTokens: number;
  };
}

/**
 * Tổng hợp TOKEN theo việc từ file vết — nguyên liệu cho mục
 * token của lệnh `stats`. Chỉ span GỐC (không có parentSpanId)
 * mới mang số token của lần chạy (span con kiểm chứng là một
 * dòng lệnh shell, không gọi model). Quy tắc trung thực như sổ
 * công sức: lần chạy worker không báo số thì KHÔNG đóng góp
 * token và được đếm riêng ở runsWithUsage — tổng token vì thế
 * là "tổng trên các lần đo được", không phải tổng thật của mọi
 * lần chạy, và người đọc thấy rõ độ phủ.
 */
export function summarizeTraceUsage(spans: TraceSpan[]): TraceUsageSummary {
  const byJob = new Map<string, JobTraceUsage>();
  for (const span of spans) {
    if (span.parentSpanId !== undefined) {
      continue;
    }
    const jobId = span.attributes[AI_OS_JOB_ID_ATTRIBUTE];
    if (typeof jobId !== "string") {
      continue;
    }
    let usage = byJob.get(jobId);
    if (!usage) {
      usage = {
        jobId,
        runs: 0,
        runsWithUsage: 0,
        inputTokens: 0,
        outputTokens: 0,
      };
      byJob.set(jobId, usage);
    }
    usage.runs += 1;
    const inputTokens = span.attributes["gen_ai.usage.input_tokens"];
    const outputTokens = span.attributes["gen_ai.usage.output_tokens"];
    const hasInput = typeof inputTokens === "number";
    const hasOutput = typeof outputTokens === "number";
    if (hasInput || hasOutput) {
      usage.runsWithUsage += 1;
      if (hasInput) {
        usage.inputTokens += inputTokens;
      }
      if (hasOutput) {
        usage.outputTokens += outputTokens;
      }
    }
  }
  const jobs = [...byJob.values()].sort((a, b) =>
    a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0,
  );
  const totals = { runs: 0, runsWithUsage: 0, inputTokens: 0, outputTokens: 0 };
  for (const usage of jobs) {
    totals.runs += usage.runs;
    totals.runsWithUsage += usage.runsWithUsage;
    totals.inputTokens += usage.inputTokens;
    totals.outputTokens += usage.outputTokens;
  }
  return { jobs, totals };
}

// ---------------------------------------------------------------------------
// XUẤT VẾT KIỂU OTLP/JSON (cải tiến 38, gom lô ở cải tiến 42):
// dịch các span của file vết sang đúng cấu trúc tối thiểu mà
// một collector OTLP (Jaeger, Grafana Tempo, OpenTelemetry
// Collector...) nhận qua HTTP POST /v1/traces: { resourceSpans:
// [ { resource, scopeSpans: [ { scope, spans } ] } ] }. Đây là
// chỗ DUY NHẤT hình dạng phẳng có chủ đích của file vết (thuộc
// tính là object key→value, kind là chuỗi "internal",
// status.code là chuỗi "STATUS_CODE_*") được dịch sang hình
// dạng OTLP chuẩn (thuộc tính là mảng {key, value} có kiểu,
// kind là số enum SPAN_KIND_INTERNAL = 1, status.code là số
// enum STATUS_CODE_OK = 1 / STATUS_CODE_ERROR = 2, số nguyên
// trong value mã hoá dạng CHUỖI như protobuf JSON quy định cho
// int64). traceId/spanId giữ nguyên hex thường như OTLP/JSON
// vẫn dùng. Hàm THUẦN: nhân/infra gọi nó cho các span của một
// lần chạy rồi POST đi — payload chứa đúng những gì span chứa,
// nên nguyên tắc content capture TẮT của cải tiến 29 áp nguyên
// cho đường xuất.
//
// GOM LÔ (cải tiến 42): từ #38 mỗi span là một POST riêng —
// một lần chạy có span kiểm chứng là hai request cho cùng một
// vết. Nay các span của CÙNG một lần chạy đi trong MỘT payload
// duy nhất: một resourceSpans (resource của mọi span ai-os đều
// là service.name = "ai-os") chứa một scopeSpans chứa mọi span
// theo đúng thứ tự ghi. buildOtlpTracePayload (một span) giữ
// lại cho tương thích — nó là trường hợp riêng của bản gom lô
// với lô đúng một phần tử, và cả hai dùng chung một đường dịch.
// ---------------------------------------------------------------------------

/** Giá trị thuộc tính kiểu OTLP/JSON: đúng một trong các trường *Value theo kiểu của giá trị gốc. */
export interface OtlpAttributeValue {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
  boolValue?: boolean;
}

/** Một cặp khoá–giá trị thuộc tính kiểu OTLP/JSON. */
export interface OtlpKeyValue {
  key: string;
  value: OtlpAttributeValue;
}

/** Một span ở hình dạng OTLP/JSON chuẩn (khác hình dạng phẳng của file vết — xem đầu mục này). */
export interface OtlpSpan {
  traceId: string;
  spanId: string;
  /** Chỉ span con (bước kiểm chứng) mới có — span gốc vắng hẳn như trong file vết. */
  parentSpanId?: string;
  name: string;
  /** SPAN_KIND_INTERNAL = 1: ai-os luôn chạy việc như tiến trình con cục bộ. */
  kind: 1;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  /** STATUS_CODE_OK = 1 / STATUS_CODE_ERROR = 2 (số enum như protobuf JSON). */
  status: { code: 1 | 2 };
}

/**
 * Toàn bộ thân POST /v1/traces: một resourceSpans, một
 * scopeSpans, và các span của MỘT lần chạy việc (cải tiến 42 —
 * từ #38 thân này luôn chứa đúng một span).
 */
export interface OtlpTracePayload {
  resourceSpans: {
    resource: { attributes: OtlpKeyValue[] };
    scopeSpans: {
      scope: { name: string };
      spans: OtlpSpan[];
    }[];
  }[];
}

/** Tên scope đo lường (instrumentation scope) của ai-os trong payload OTLP. */
export const AI_OS_OTLP_SCOPE_NAME = "ai-os";

/** Dịch một giá trị thuộc tính phẳng của file vết sang giá trị có kiểu của OTLP. */
function toOtlpAttributeValue(
  value: string | number | boolean,
): OtlpAttributeValue {
  if (typeof value === "string") {
    return { stringValue: value };
  }
  if (typeof value === "boolean") {
    return { boolValue: value };
  }
  // Số nguyên (mọi thuộc tính số của ai-os đều nguyên: độ dài
  // ký tự, mã thoát, số token) → intValue dạng chuỗi như
  // protobuf JSON mã hoá int64; số lẻ (không xảy ra với span
  // ai-os hiện tại) → doubleValue để không lặng lẽ làm tròn.
  return Number.isInteger(value)
    ? { intValue: String(value) }
    : { doubleValue: value };
}

/** Dịch MỘT span phẳng của file vết sang hình dạng span OTLP/JSON có kiểu. */
function toOtlpSpan(span: TraceSpan): OtlpSpan {
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId !== undefined
      ? { parentSpanId: span.parentSpanId }
      : {}),
    name: span.name,
    kind: 1,
    startTimeUnixNano: span.startTimeUnixNano,
    endTimeUnixNano: span.endTimeUnixNano,
    attributes: Object.entries(span.attributes).map(([key, value]) => ({
      key,
      value: toOtlpAttributeValue(value),
    })),
    status: { code: span.status.code === "STATUS_CODE_OK" ? 1 : 2 },
  };
}

/**
 * Dựng payload OTLP/JSON cho MỘT span của file vết. Resource
 * chỉ khai tối thiểu `service.name = "ai-os"` — đủ để collector
 * phân loại nguồn; ai-os không bịa thêm thuộc tính resource
 * (host, version...) mà tầng này không có nguồn tin cậy.
 */
export function buildOtlpTracePayload(span: TraceSpan): OtlpTracePayload {
  return buildOtlpTracePayloadForSpans([span]);
}

/**
 * Dựng payload OTLP/JSON cho CẢ LÔ span của một lần chạy việc
 * (cải tiến 42): mọi span vào chung một resourceSpans → một
 * scopeSpans, giữ đúng thứ tự truyền vào (span gốc trước, span
 * con kiểm chứng sau — đúng thứ tự nhân ghi vào file vết).
 * Resource vẫn chỉ `service.name = "ai-os"` như bản một span:
 * mọi span ai-os dùng chung resource này nên gom chung là
 * đúng cấu trúc OTLP, không mất thông tin. Lô rỗng cho payload
 * có mảng spans rỗng (hàm thuần không cấm — tầng gọi không bao
 * giờ POST lô rỗng, xem cổng TraceExporter).
 */
export function buildOtlpTracePayloadForSpans(
  spans: TraceSpan[],
): OtlpTracePayload {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "ai-os" } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: AI_OS_OTLP_SCOPE_NAME },
            spans: spans.map(toOtlpSpan),
          },
        ],
      },
    ],
  };
}
