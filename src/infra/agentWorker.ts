// Bộ chạy worker AGENT — bước v0.2: việc được làm bởi một AGENT NGOÀI
// (ví dụ một CLI agent) thay vì một lệnh shell thường.
// Việc loại "agent" mang theo PROMPT trong trường commandLine. Adapter này
// khởi chạy lệnh agent đã cấu hình (tên lệnh + tham số, đọc từ config.json
// của OS — KHÔNG gắn cứng nhà cung cấp nào), truyền prompt qua stdin,
// thu đầu ra có trần kích thước, và áp trần thời gian như worker shell:
// quá hạn thì tiến trình bị giết. Mã thoát khác 0 → kết quả thất bại,
// và nhân điều phối áp cơ chế thử lại (maxRetries) như mọi loại việc khác.
// Việc tới được đây nghĩa là prompt đã qua cổng chính sách.
//
// Agent chạy qua CÙNG cổng thắt chặt như worker shell (xem
// infra/workerEnvironment.ts và infra/shellWorker.ts):
// - Thư mục làm việc RIÊNG của việc + biến môi trường ĐÃ GỘT — cả hai xin
//   từ cổng môi trường: agent không thấy bí mật (*KEY*/*TOKEN*/...) của
//   tiến trình cha, HOME trỏ vào thư mục riêng của việc, và file agent
//   ghi theo đường TƯƠNG ĐỐI rơi vào hộp của việc. Hệ quả thực tế: agent
//   nào cần cấu hình/khoá riêng của nó phải tự mang theo (đường dẫn tuyệt
//   đối hoặc tham số cấu hình), vì $HOME của nó ở đây là hộp cát.
// - Giới hạn bộ nhớ ảo bằng `ulimit -v` theo cùng cấu hình
//   workerMemoryLimitMb: cơ chế spawn trực tiếp không có shell để đặt
//   ulimit, nên khi có trần (> 0) lệnh agent được bọc qua
//   `sh -c 'ulimit -v <KB>; exec "$@"'` — exec giữ nguyên tiến trình
//   (cùng PID) nên trần thời gian (AbortSignal) và việc giết khi vượt
//   trần đầu ra vẫn trúng đúng agent, và tham số đi qua "$@" nên không
//   bị diễn giải lại bởi shell. Trần <= 0 thì spawn trực tiếp như cũ.
//   LƯU Ý đã kiểm chứng (xem KET-QUA-CHAY-THAT.md): ulimit -v tính theo
//   KHÔNG GIAN ĐỊA CHỈ ẢO — agent chạy bằng Node/V8 đặt trước hơn 1GB
//   địa chỉ ảo nên KHÔNG khởi động nổi dưới trần mặc định 512MB (thoát
//   133 cả ở trần 1GB; sống ở 4GB). Agent dạng đó cần nâng
//   workerMemoryLimitMb trong config.json hoặc đặt <= 0 để tắt trần —
//   đúng cùng lưu ý như việc shell chạy node bên trong.
// - TẦNG CÁCH LY mức hệ điều hành (tuỳ chọn, qua cổng JobIsolator — xem
//   infra/isolation.ts): khi được lắp, argv khởi chạy của agent (đã gồm
//   vỏ ulimit nếu có trần bộ nhớ) được bọc thêm `unshare` ở NGOÀI CÙNG:
//   agent chạy trong network namespace rỗng (mạng tắt) + mount
//   namespace riêng như việc shell. Worker agent spawn theo MẢNG tham
//   số nên tầng cách ly bọc theo đúng mảng đó (JobIsolator.wrapArgv) —
//   tham số không bị nối chuỗi qua shell. Thứ tự cuối cùng khi có cả
//   hai lớp: unshare → sh (đặt ulimit) → exec → agent: ulimit áp bên
//   TRONG namespace cho đúng tiến trình agent (exec giữ nguyên tiến
//   trình), prompt vẫn truyền qua stdin của tiến trình con trực tiếp
//   (unshare chuyển tiếp stdin nguyên vẹn xuống agent). Kỷ luật giết
//   có một khác biệt đã kiểm chứng thật: unshare CHẶN SIGTERM trong
//   lúc chờ việc con, nên khi lệnh thực sự chạy sau unshare (mức
//   namespaces/network), trần thời gian + trần đầu ra giết tiến trình
//   con trực tiếp (unshare) bằng SIGKILL — lúc đó cờ --kill-child mới
//   kéo đúng agent chết theo ngay; các trường hợp còn lại vẫn SIGTERM
//   như cũ. Mức cách ly THỰC TẾ được ghi vào kết quả (trường
//   isolation — nhân ghi tiếp sự kiện job.isolation) và nối dòng
//   "[cách ly: ...]" vào cuối đầu ra, kể cả khi việc failed. Không lắp
//   bộ bọc thì worker chạy đúng như trước, kết quả không có trường này.
// - SỔ CÔNG SỨC: như worker shell — thời lượng đơn điệu + lấy mẫu
//   CPU/bộ nhớ của cây tiến trình qua /proc (infra/processSampler.ts)
//   gắn vào kết quả qua metrics + signal ở MỌI nhánh kết thúc, để nhân
//   ghi vào nhật ký; việc bị giết vì quá trần mang thời lượng thực tới
//   lúc bị giết.
// - CẮM AI THẬT (cải tiến 22): ba cơ chế để lệnh agent là một AI thật
//   thay vì lệnh mẫu. (1) HỢP ĐỒNG PROMPT LINH HOẠT: tham số cấu hình
//   chứa "{prompt}" thì prompt thay vào mảng tham số (resolveAgentArgs)
//   — CLI agent nhận prompt qua tham số dùng được, CLI nhận qua stdin
//   giữ nguyên. (2) ENV TRUYỀN CÓ CHỌN LỌC: cấu hình khai
//   envPassthrough (tên biến, ví dụ biến khoá API) thì đúng các biến
//   đó được lấy từ môi trường tiến trình OS vào lần chạy — ngoại lệ
//   tường minh duy nhất của cổng gột biến, chỉ cho việc agent. (3)
//   MẠNG RIÊNG CHO AGENT: tuỳ chọn allowNetwork (cấu hình
//   agentAllowNetwork của chủ, mặc định tắt) truyền qua bối cảnh
//   backend — hộp agent được dùng mạng khi chủ bật, ghi chú cách ly
//   nói nổi bật; việc shell không có công tắc này. Và CHỐT TIN CẬY:
//   mọi kết quả mang agentCommand (lệnh + tham số hiệu lực, ĐÃ CHE
//   GIẤU giá trị giống bí mật) để nhân ghi sự kiện job.agent — lệnh
//   agent là mã bên thứ ba chủ cấu hình tin tưởng, hộp cát là hàng
//   rào duy nhất, và sổ phải nói rõ lệnh nào đã chạy.
// - PROXY GIẤU KHOÁ (cải tiến 26, xem infra/keyProxy.ts): khi cấu
//   hình agentWorker.keyProxy BẬT, envPassthrough KHÔNG còn đưa
//   khoá thật xuống agent nữa. Worker dựng một proxy HTTP cục bộ
//   cho đúng lần chạy: môi trường của agent nhận URL proxy (qua
//   biến urlEnv) và biến khoá nhận một TOKEN GIỮ CHỖ sinh ngẫu
//   nhiên; proxy kiểm tra token rồi thay bằng khoá thật khi chuyển
//   tiếp tới upstream. Khoá thật chỉ sống trong tiến trình ai-os —
//   không vào môi trường của agent, không vào hồ sơ việc/nhật ký
//   (nó vẫn nằm trong danh sách che giấu của describeAgentCommand
//   như mọi bí mật đã biết). Proxy đóng ở MỌI nhánh kết thúc của
//   lần chạy. Mặc định TẮT: không cấu hình keyProxy thì hành vi y
//   như cải tiến 22.
// - KÊNH PHỤ USAGE (cải tiến 30): worker đặt biến môi trường
//   AIOS_USAGE_FILE cho MỌI lần chạy agent. Giá trị của biến CHỈ
//   LÀ TÊN FILE (".aios-usage.json"), hiểu theo thư mục làm việc
//   của lần chạy — KHÔNG phải đường dẫn tuyệt đối phía máy chủ:
//   mọi backend đều đặt thư mục làm việc của agent là thư mục
//   riêng của việc nhưng ở đường dẫn khác nhau (đường dẫn thật ở
//   chạy trực tiếp/namespace, /work ở jail/Docker/microVM), nên
//   tên tương-đối-theo-cwd là dạng duy nhất đúng ở mọi backend.
//   Lệnh agent nào biết số token thật (adapter đóng gói
//   adapters/openai-agent.mjs đọc trường `usage` của phản hồi
//   API) ghi vào file đó một JSON nhỏ {model, inputTokens,
//   outputTokens} thay vì in ra stdout — stdout/stderr của agent
//   được gộp thành đầu ra của việc nên bất cứ thứ gì in ra đó đều
//   làm bẩn đầu ra (và nguyên liệu ngữ cảnh phụ thuộc/bộ nhớ).
//   Khi lần chạy kết thúc, worker đọc file từ thư mục làm việc,
//   validate CHẶT (parseAgentUsageFile) rồi điền vào
//   WorkerResult.usage — kênh cấu trúc nhân dùng cho span
//   tracing (cải tiến 29) — và XOÁ file ngay trong đích kết
//   thúc, trước khi nhân kiểm kê sản phẩm đầu ra/bảng kê
//   worktree, nên file không bao giờ lọt vào hồ sơ việc. File
//   vắng/hỏng/sai dạng → usage vắng lặng lẽ, lần chạy không hề
//   hấn gì; lệnh agent tuỳ biến không ghi file thì hành vi y
//   như trước. Trước khi spawn, worker xoá sẵn file cùng tên
//   còn sót từ lần thử trước của cùng việc (thư mục riêng dùng
//   chung giữa các lần thử) để không đọc nhầm số cũ. Giới hạn
//   thành thật: lệnh agent tự đổi thư mục làm việc trước khi
//   ghi, hoặc một CLI agent gọi adapter từ thư mục khác, thì
//   file rơi sai chỗ và usage vắng — vô hại, chỉ mất số.
import { spawn } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { formatTimeoutSeconds, type Job } from "../domain/job.js";
import type {
  IsolationLevel,
  RunMetrics,
  SandboxBackend,
  SandboxLaunch,
  WorkerResult,
  WorkerRunner,
  WorkerUsage,
} from "../domain/ports.js";
import type { JobIsolator } from "./isolation.js";
import {
  generateProxyPlaceholder,
  startKeyProxy,
  type RunningKeyProxy,
} from "./keyProxy.js";
import { startProcessSampler } from "./processSampler.js";
import { runForceKillSteps } from "./sandbox.js";
import type {
  WorkerEnvironment,
  WorkerLaunchContext,
} from "./workerEnvironment.js";

/** Cấu hình lệnh agent ngoài — chủ đặt trong config.json, mục "agentWorker". */
export interface AgentWorkerConfig {
  /** Tên lệnh agent (tìm theo PATH), ví dụ "my-agent-cli". */
  command: string;
  /**
   * Tham số cố định truyền cho lệnh mỗi lần chạy, ví dụ ["run", "--quiet"].
   * HỢP ĐỒNG PROMPT LINH HOẠT: một tham số chứa chỗ giữ chỗ "{prompt}"
   * (xem PROMPT_PLACEHOLDER) thì prompt của việc được thay vào đúng vị
   * trí đó trong MẢNG tham số (không qua shell — ký tự đặc biệt trong
   * prompt không thể vỡ lệnh hay tiêm lệnh) và prompt KHÔNG còn được
   * gửi qua stdin nữa; không tham số nào chứa chỗ giữ chỗ thì giữ
   * hành vi gốc: tham số nguyên vẹn, prompt đi qua stdin.
   */
  args: string[];
  /**
   * Tên các biến môi trường của TIẾN TRÌNH OS mà chủ cho phép truyền
   * NGUYÊN GIÁ TRỊ xuống việc agent (ví dụ tên biến chứa khoá API cho
   * bộ chuyển adapters/openai-agent.mjs). Cổng môi trường vốn gột hết
   * các biến họ KEY, TOKEN, SECRET, PASSWORD của tiến trình cha; danh sách này là ngoại lệ
   * TƯỜNG MINH duy nhất, và chỉ áp cho việc agent — việc shell không
   * bao giờ nhận. Giá trị chỉ sống trong bộ nhớ của lần chạy: không
   * ghi vào config, không vào nhật ký (mô tả lệnh ghi vào nhật ký
   * che giấu chính các giá trị này — xem describeAgentCommand),
   * không vào đầu ra của việc. Vắng mặt = không truyền gì (hành vi
   * cũ).
   */
  envPassthrough?: string[];
  /**
   * PROXY GIẤU KHOÁ (cải tiến 26 — xem AgentKeyProxyConfig): khi
   * khai và bật, khoá API KHÔNG xuống môi trường của agent bằng
   * giá trị thật nữa — agent nhận token giữ chỗ + URL proxy cục
   * bộ, proxy thay khoá thật trên đường ra. Vắng mặt = tắt, hành
   * vi đúng như cải tiến 22.
   */
  keyProxy?: AgentKeyProxyConfig;
}

/**
 * Cấu hình PROXY GIẤU KHOÁ cho việc agent (cải tiến 26, mục
 * "agentWorker.keyProxy" trong config.json — điểm lắp ráp main.ts
 * đã validate và điền mặc định trước khi tới đây). Cơ chế đầy đủ ở
 * infra/keyProxy.ts; ở worker này nó có nghĩa: biến keyEnv KHÔNG
 * được cộng vào môi trường agent bằng giá trị thật (kể cả khi nó
 * nằm trong envPassthrough) — thay vào đó agent nhận token giữ
 * chỗ ở biến keyEnv và URL proxy ở biến urlEnv, còn khoá thật chỉ
 * nằm trong proxy của lần chạy.
 */
export interface AgentKeyProxyConfig {
  /** Công tắc: chỉ true mới bật. main.ts chỉ gắn cấu hình này khi chủ bật tường minh. */
  enabled: boolean;
  /** URL gốc của API agent thật mà proxy chuyển tiếp tới (http/https). */
  upstream: string;
  /**
   * TÊN biến môi trường chứa khoá API thật trong môi trường của
   * tiến trình OS — chỉ tên nằm trong cấu hình, giá trị được đọc
   * lúc lần chạy bắt đầu và chỉ sống trong bộ nhớ (kỷ luật cải
   * tiến 22). Đây cũng là tên biến mà agent nhận TOKEN GIỮ CHỖ
   * qua: agent không cần biết nó đang nói chuyện qua proxy.
   */
  keyEnv: string;
  /**
   * TÊN biến môi trường mà worker đặt URL proxy vào cho agent
   * đọc (mặc định ở điểm lắp ráp: "AIOS_AGENT_API_URL" — đúng
   * biến bộ chuyển adapters/openai-agent.mjs đọc).
   */
  urlEnv: string;
  /** Cổng proxy trên 127.0.0.1; 0 = hệ điều hành chọn cổng trống theo lần chạy. */
  port: number;
}

/** Chỗ giữ chỗ prompt trong mẫu tham số của lệnh agent (xem AgentWorkerConfig.args). */
export const PROMPT_PLACEHOLDER = "{prompt}";

/**
 * Tên biến môi trường của KÊNH PHỤ USAGE (cải tiến 30): worker đặt
 * biến này cho mọi lần chạy agent, giá trị CHỈ LÀ TÊN FILE (xem
 * AGENT_USAGE_FILE_NAME) hiểu theo thư mục làm việc của lần chạy —
 * dạng duy nhất đúng ở mọi backend sandbox (xem ghi chú đầu file).
 * Adapter đóng gói adapters/openai-agent.mjs đọc đúng tên biến
 * này — hai phía phải khớp nhau, đổi tên là đổi cả hai nơi.
 */
export const AGENT_USAGE_ENV = "AIOS_USAGE_FILE";

/** Tên file usage trong thư mục làm việc của lần chạy (xem AGENT_USAGE_ENV). */
export const AGENT_USAGE_FILE_NAME = ".aios-usage.json";

/** Trần độ dài tên model trong file usage — tên model thật luôn ngắn hơn nhiều. */
const MAX_USAGE_MODEL_CHARS = 200;

/**
 * Validate nội dung file usage do lệnh agent ghi (cải tiến 30) —
 * hàm thuần để test kiểm chứng mọi nhánh. File là đầu vào KHÔNG
 * tin cậy (mã bên thứ ba ghi), nên kỷ luật là CHẶT và toàn cục:
 * một trường có mặt mà sai dạng là CẢ file bị bỏ (trả null), thay
 * vì nhận nửa vời — số token sai còn tệ hơn không có số. Luật:
 * - Nội dung phải là JSON, gốc là object (không mảng/không null).
 * - Ít nhất một trong hai số token phải có mặt; số có mặt phải là
 *   số nguyên an toàn (Number.isSafeInteger) và ≥ 0.
 * - `model` vắng cũng được; có mặt thì phải là chuỗi 1..200 ký tự
 *   sau khi cắt khoảng trắng, không chứa ký tự điều khiển.
 * - Trường lạ bị bỏ qua (adapter tương lai thêm trường không vỡ).
 * Trả WorkerUsage chỉ gồm các trường hợp lệ đã có mặt; null = coi
 * như không có usage — người gọi bỏ qua lặng lẽ, không lỗi việc.
 */
export function parseAgentUsageFile(text: string): WorkerUsage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const usage: WorkerUsage = {};
  if (record.model !== undefined) {
    if (typeof record.model !== "string") {
      return null;
    }
    const model = record.model.trim();
    const hasControlChar = [...model].some((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code < 0x20 || code === 0x7f;
    });
    if (
      model.length === 0 ||
      model.length > MAX_USAGE_MODEL_CHARS ||
      hasControlChar
    ) {
      return null;
    }
    usage.model = model;
  }
  let tokenFields = 0;
  for (const field of ["inputTokens", "outputTokens"] as const) {
    const value = record[field];
    if (value === undefined) {
      continue;
    }
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      return null;
    }
    usage[field] = value;
    tokenFields += 1;
  }
  if (tokenFields === 0) {
    return null;
  }
  return usage;
}

/**
 * Phân giải tham số HIỆU LỰC của một lần chạy agent: có chỗ giữ chỗ
 * "{prompt}" trong bất kỳ tham số nào → thay prompt vào mọi chỗ giữ
 * chỗ (theo từng phần tử của mảng — không nối chuỗi, không qua
 * shell) và prompt không đi qua stdin; không có → tham số nguyên
 * vẹn và prompt đi qua stdin như hành vi gốc. Hàm thuần để test
 * kiểm chứng cả hai đường.
 */
export function resolveAgentArgs(
  config: AgentWorkerConfig,
  prompt: string,
): { args: string[]; promptViaStdin: boolean } {
  const templated = config.args.some((arg) => arg.includes(PROMPT_PLACEHOLDER));
  if (!templated) {
    return { args: [...config.args], promptViaStdin: true };
  }
  return {
    args: config.args.map((arg) => arg.split(PROMPT_PLACEHOLDER).join(prompt)),
    promptViaStdin: false,
  };
}

/** Giá trị tham số tự nó trông giống khoá truy cập của các nhà cung cấp phổ biến. */
const SECRET_ARG_VALUE =
  /^(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|AKIA[0-9A-Z]{12,}|xox[baprs]-[A-Za-z0-9-]{8,})/;
/** Tên cờ mà GIÁ TRỊ đi sau nó là bí mật (kiểu --api-key <giá trị>). */
const SECRET_FLAG =
  /^--?(api[-_]?key|apikey|token|access[-_]?token|secret|password|passwd|auth)$/i;
/** Gán kiểu TÊN_BIẾN=giá trị mà tên biến trông giống bí mật. */
const SECRET_ASSIGNMENT =
  /^([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Za-z0-9_]*)=.+$/i;

/**
 * Che giấu MỘT tham số trước khi ghi vào nhật ký: thay mọi lần xuất
 * hiện của các giá trị bí mật đã biết (khoá được truyền qua
 * envPassthrough) bằng "***", che giá trị tự trông giống khoá, che
 * vế phải của gán TÊN=giá trị có tên giống bí mật, và che tham số
 * đứng ngay sau một cờ bí mật. Tên lệnh và các tham số thường giữ
 * nguyên — sổ phải đọc được lệnh gì đã chạy, chỉ giá trị bí mật là
 * không được nằm trong sổ.
 */
export function redactAgentArg(
  arg: string,
  secretValues: readonly string[],
  previousArg?: string,
): string {
  let out = arg;
  for (const value of secretValues) {
    if (value.length >= 4 && out.includes(value)) {
      out = out.split(value).join("***");
    }
  }
  if (SECRET_ARG_VALUE.test(out)) {
    return "***";
  }
  const assignment = SECRET_ASSIGNMENT.exec(out);
  if (assignment) {
    return `${assignment[1]}=***`;
  }
  if (previousArg !== undefined && SECRET_FLAG.test(previousArg)) {
    return "***";
  }
  return out;
}

/**
 * Mô tả lệnh agent đã chạy (tên lệnh + tham số hiệu lực) để nhân
 * ghi vào nhật ký (sự kiện job.agent) — đã che giấu bí mật qua
 * redactAgentArg. Đây là bằng chứng sổ sách cho chốt tin cậy: lệnh
 * agent là mã bên thứ ba chủ cấu hình, và sổ nói rõ đúng lệnh nào
 * đã chạy trong hộp.
 */
export function describeAgentCommand(
  command: string,
  args: readonly string[],
  secretValues: readonly string[] = [],
): string {
  const parts = [command, ...args];
  return parts
    .map((part, i) =>
      redactAgentArg(part, secretValues, i > 0 ? parts[i - 1] : undefined),
    )
    .join(" ");
}

export interface AgentWorkerOptions {
  /** Cổng chuẩn bị môi trường chạy đã thắt chặt (thư mục riêng + env đã gột). */
  environment: WorkerEnvironment;
  /**
   * Giới hạn bộ nhớ ảo cho tiến trình agent (MB), thi hành bằng
   * `ulimit -v` qua vỏ bọc sh + exec. <= 0 = không áp giới hạn
   * (xem PolicyConfig.workerMemoryLimitMb).
   */
  memoryLimitMb: number;
  /**
   * Tầng cách ly mức hệ điều hành (tuỳ chọn — xem infra/isolation.ts):
   * khi được lắp, bộ bọc quyết định chương trình khởi chạy trực tiếp
   * (unshare bọc NGOÀI argv của agent khi máy có khả năng, chương
   * trình gốc khi không khả dụng/đã tắt) và mức cách ly thực tế được
   * ghi vào kết quả. Không lắp = spawn trực tiếp như trước, kết quả
   * không có trường isolation.
   */
  isolator?: JobIsolator;
  /**
   * BACKEND SANDBOX (tuỳ chọn — xem domain/ports.ts và
   * infra/sandbox.ts): khi được lắp, backend THẮNG tuỳ chọn isolator
   * ở trên và quyết định toàn bộ lần chạy trong hộp: argv khởi chạy,
   * mức cách ly + ghi chú, tín hiệu giết, dãy kết liễu hộp khi quá
   * trần, và việc có lấy mẫu cây tiến trình cho sổ công sức hay
   * không. Worker truyền ARGV THÔ của agent (không vỏ ulimit) —
   * trần bộ nhớ do backend thi hành bên trong lần chạy (vỏ
   * ulimit+exec ở backend namespace, cgroup ở backend Docker);
   * prompt vẫn truyền qua stdin của tiến trình con trực tiếp (CLI
   * docker chuyển tiếp stdin vào hộp nhờ cờ -i).
   */
  backend?: SandboxBackend;
  /**
   * Công tắc MẠNG riêng cho việc agent (cấu hình agentAllowNetwork
   * của chủ, mặc định false): true = lần chạy agent được dùng mạng
   * (backend namespace bỏ lớp network namespace, backend Docker bỏ
   * --network none) vì agent gọi API cần mạng; ghi chú cách ly của
   * lần chạy nói nổi bật chuyện này. false/vắng mặt = hộp tắt mạng
   * như mọi việc — agent CLI cục bộ không cần mạng vẫn chạy được.
   * Công tắc này CHỈ sống ở worker agent: worker shell không có nó.
   */
  allowNetwork?: boolean;
  /**
   * Môi trường của tiến trình OS để phân giải envPassthrough của
   * cấu hình agent (giá trị khoá API...); mặc định process.env.
   * Tiêm được để test không đụng môi trường thật.
   */
  parentEnv?: NodeJS.ProcessEnv;
}

const MAX_OUTPUT_BYTES = 64 * 1024;

/** Tín hiệu/dấu hiệu cho thấy tiến trình chết vì bị từ chối cấp phát bộ nhớ — cùng bộ dấu hiệu như worker shell. */
const MEMORY_DEATH_SIGNALS = new Set(["SIGABRT", "SIGSEGV", "SIGTRAP"]);
const MEMORY_DEATH_TEXT =
  /out of memory|memoryerror|cannot allocate|bad_alloc|allocation failure|resource temporarily unavailable/i;

export class AgentWorker implements WorkerRunner {
  constructor(
    private readonly agentConfig: AgentWorkerConfig,
    private readonly timeoutMs: number,
    private readonly options: AgentWorkerOptions,
  ) {}

  async run(job: Job): Promise<WorkerResult> {
    // Chuẩn bị môi trường (thư mục riêng + bản sao worktree nếu việc
    // có nguồn) có thể lỗi TRƯỚC khi chạy — nguồn worktree không
    // tồn tại/quá trần kích thước, đĩa không ghi được...: biến thành
    // kết quả failed rõ lý do thay vì ném qua nhân làm hỏng cả chu
    // kỳ; agent không được khởi động ở nhánh này. Cùng kỷ luật với
    // worker shell.
    let launch: WorkerLaunchContext;
    try {
      launch = await this.options.environment.prepare(job);
    } catch (err) {
      return {
        ok: false,
        exitCode: null,
        output: `[không chuẩn bị được môi trường chạy: ${err instanceof Error ? err.message : String(err)}]`,
      };
    }
    const limitMb = this.options.memoryLimitMb;
    const limitKb = limitMb > 0 ? Math.floor(limitMb) * 1024 : 0;

    // HỢP ĐỒNG PROMPT: mẫu tham số có "{prompt}" thì prompt thay vào
    // tham số (và stdin đóng trống), không có thì prompt qua stdin
    // như cũ — xem resolveAgentArgs.
    const { args: effectiveArgs, promptViaStdin } = resolveAgentArgs(
      this.agentConfig,
      job.commandLine,
    );

    // ENV TRUYỀN CÓ CHỌN LỌC (envPassthrough): cổng môi trường đã gột
    // hết bí mật của tiến trình cha; ở đây chỉ những TÊN BIẾN chủ
    // khai tường minh trong cấu hình agent mới được lấy lại giá trị
    // từ môi trường của tiến trình OS và cộng vào env của lần chạy
    // này. Giá trị được giữ trong bộ nhớ để che giấu khi mô tả lệnh
    // ghi nhật ký (secretValues) — không bao giờ ghi ra đâu khác.
    const launchEnv: Record<string, string> = { ...launch.env };
    // KÊNH PHỤ USAGE (cải tiến 30): file usage của lần chạy này
    // nằm trong thư mục làm việc của việc. Xoá sẵn bản còn sót từ
    // lần thử trước của cùng việc (thư mục riêng dùng chung giữa
    // các lần thử) để đích kết thúc chỉ đọc số của ĐÚNG lần chạy
    // này; biến môi trường cho agent chỉ mang TÊN FILE (hiểu theo
    // thư mục làm việc — xem AGENT_USAGE_ENV) — lệnh agent nào
    // không biết kênh này thì bỏ qua biến, vô hại.
    const usageFilePath = join(launch.cwd, AGENT_USAGE_FILE_NAME);
    await rm(usageFilePath, { force: true }).catch(() => {});
    launchEnv[AGENT_USAGE_ENV] = AGENT_USAGE_FILE_NAME;
    const secretValues: string[] = [];
    const parentEnv = this.options.parentEnv ?? process.env;
    // PROXY GIẤU KHOÁ (cải tiến 26): cấu hình proxy HIỆU LỰC của lần
    // chạy này — null khi chủ không khai hoặc để tắt (hành vi cũ).
    const keyProxyConfig =
      this.agentConfig.keyProxy?.enabled === true
        ? this.agentConfig.keyProxy
        : null;
    for (const name of this.agentConfig.envPassthrough ?? []) {
      const value = parentEnv[name];
      if (typeof value === "string" && value.length > 0) {
        secretValues.push(value);
        // Khi proxy bật, biến chứa khoá của proxy KHÔNG xuống env
        // của agent bằng giá trị thật — giá trị vẫn vào danh sách
        // che giấu (để mô tả lệnh trong nhật ký gột nó), còn env
        // nhận token giữ chỗ ở bước dựng proxy dưới đây.
        if (keyProxyConfig && name === keyProxyConfig.keyEnv) {
          continue;
        }
        launchEnv[name] = value;
      }
    }
    // Khoá thật của proxy được phân giải ở đây (trước khi dựng mô
    // tả lệnh) để nó nằm trong danh sách che giấu kể cả khi tên biến
    // khoá KHÔNG nằm trong envPassthrough — chủ bật proxy là đã
    // khai tường minh biến đó cho cơ chế này. Chỉ TÊN biến nằm
    // trong cấu hình; giá trị đọc từ môi trường tiến trình OS và
    // chỉ sống trong bộ nhớ của lần chạy.
    let keyProxyRealKey: string | null = null;
    if (keyProxyConfig) {
      const value = parentEnv[keyProxyConfig.keyEnv];
      if (typeof value === "string" && value.length > 0) {
        keyProxyRealKey = value;
        if (!secretValues.includes(value)) {
          secretValues.push(value);
        }
      }
    }

    // Mô tả lệnh agent ĐÃ CHE GIẤU bí mật — gắn vào MỌI kết quả của
    // lần chạy này để nhân ghi sự kiện job.agent vào nhật ký (chốt
    // tin cậy: sổ nói rõ lệnh bên thứ ba nào đã chạy).
    const agentCommand = describeAgentCommand(
      this.agentConfig.command,
      effectiveArgs,
      secretValues,
    );

    // DỰNG PROXY GIẤU KHOÁ cho lần chạy này (khi bật): thiếu khoá
    // trong môi trường tiến trình OS hoặc proxy không bind được →
    // failed rõ lý do TRƯỚC khi agent khởi động (như lỗi chuẩn bị
    // môi trường/hộp cát), vì chạy agent mà không có proxy là chạy
    // sai hình dạng chủ đã cấu hình. Proxy dựng XONG mới cộng token
    // giữ chỗ + URL của nó vào env — cả hai đều không phải bí mật
    // cần che (token chết cùng lần chạy, URL là loopback cục bộ).
    let keyProxy: RunningKeyProxy | null = null;
    if (keyProxyConfig) {
      if (keyProxyRealKey === null) {
        return {
          ok: false,
          exitCode: null,
          agentCommand,
          output: `[proxy giấu khoá đang bật nhưng biến môi trường ${keyProxyConfig.keyEnv} (chứa khoá API thật) chưa được đặt trong môi trường của tiến trình ai-os — agent không được khởi động. Đặt biến đó trong shell khởi động ai-os; chỉ TÊN biến nằm trong config.json, giá trị không bao giờ ghi vào file.]`,
        };
      }
      try {
        keyProxy = await startKeyProxy({
          upstream: keyProxyConfig.upstream,
          realKey: keyProxyRealKey,
          placeholder: generateProxyPlaceholder(),
          port: keyProxyConfig.port,
        });
      } catch (err) {
        return {
          ok: false,
          exitCode: null,
          agentCommand,
          output: `[không khởi động được proxy giấu khoá: ${err instanceof Error ? err.message : String(err)}]`,
        };
      }
      launchEnv[keyProxyConfig.keyEnv] = keyProxy.placeholder;
      launchEnv[keyProxyConfig.urlEnv] = keyProxy.url;
    }

    // DỰNG LẦN CHẠY: hai đường — backend sandbox (đường mới, thắng)
    // hoặc đường cũ (vỏ ulimit tự bọc + bộ bọc cách ly). Cả hai kết
    // về cùng một bộ giá trị: chương trình + argv khởi chạy, mức
    // cách ly thực tế, tín hiệu giết khi quá trần, và (chỉ đường
    // backend) toàn bộ SandboxLaunch để dùng dãy kết liễu hộp.
    let spawnFile: string;
    let spawnArgs: string[];
    let killSignal: NodeJS.Signals;
    let sandboxLaunch: SandboxLaunch | null = null;
    let isolated: { level: IsolationLevel; note: string } | null = null;
    if (this.options.backend) {
      // Backend sandbox: truyền ARGV THÔ của agent — trần bộ nhớ do
      // backend thi hành bên trong lần chạy nó dựng (vỏ ulimit+exec
      // ở backend namespace, cgroup ở backend Docker). Backend
      // không dựng được lần chạy thì thành failed rõ lý do như lỗi
      // chuẩn bị môi trường, agent không được khởi động.
      try {
        sandboxLaunch = await this.options.backend.prepareArgv(
          [this.agentConfig.command, ...effectiveArgs],
          {
            workDir: launch.cwd,
            jobId: job.id,
            attempt: job.attempts,
            memoryLimitMb: limitMb,
            env: launchEnv,
            // Công tắc mạng RIÊNG của việc agent (cấu hình
            // agentAllowNetwork của chủ) — backend quyết hình dạng
            // hộp theo nó và ghi chú nói rõ mạng BẬT khi bật.
            allowNetwork: this.options.allowNetwork === true,
          },
        );
      } catch (err) {
        // Proxy của lần chạy (nếu đã dựng) phải đóng ở cả nhánh lỗi
        // này — nó chỉ sống theo lần chạy, không để rò tiến trình
        // lắng nghe mang khoá thật sau khi việc đã kết thúc.
        await keyProxy?.close();
        return {
          ok: false,
          exitCode: null,
          agentCommand,
          output: `[không chuẩn bị được hộp cát: ${err instanceof Error ? err.message : String(err)}]`,
        };
      }
      spawnFile = sandboxLaunch.file;
      spawnArgs = sandboxLaunch.args;
      killSignal = sandboxLaunch.killSignal;
      isolated = {
        level: sandboxLaunch.level,
        note: sandboxLaunch.note,
      };
    } else {
      // Có trần bộ nhớ: bọc lệnh agent qua sh để đặt ulimit -v cho
      // chính tiến trình đó rồi exec thay thế — agent vẫn là tiến
      // trình con trực tiếp của OS (cùng PID sau exec), tham số
      // truyền qua "$@" nguyên vẹn. Không có trần: spawn trực tiếp
      // như trước.
      const command = limitKb > 0 ? "sh" : this.agentConfig.command;
      const args =
        limitKb > 0
          ? [
              "-c",
              `ulimit -v ${limitKb}; exec "$@"`,
              "ai-os-agent",
              this.agentConfig.command,
              ...effectiveArgs,
            ]
          : effectiveArgs;

      // Tầng cách ly (nếu được lắp) bọc NGOÀI CÙNG quanh argv vừa
      // dựng — theo đúng mảng tham số, không nối chuỗi qua shell:
      // khi có cả vỏ ulimit, cấu trúc cuối là unshare → sh (ulimit)
      // → exec → agent. Bộ bọc trả chương trình khởi chạy trực tiếp
      // + dãy tham số đầy đủ; không lắp bộ bọc thì spawn đúng argv
      // gốc như trước.
      const wrapped = this.options.isolator
        ? await this.options.isolator.wrapArgv([command, ...args], {
            workDir: launch.cwd,
            // Công tắc mạng riêng của việc agent — như đường backend.
            networkAllowed: this.options.allowNetwork === true,
          })
        : null;
      spawnFile = wrapped?.file ?? command;
      spawnArgs = wrapped?.args ?? args;
      isolated = wrapped
        ? { level: wrapped.level, note: wrapped.note }
        : null;

      // TÍN HIỆU giết khi quá trần (thời gian/đầu ra) — khác nhau
      // theo lệnh có THỰC SỰ chạy sau unshare hay không, đã kiểm
      // chứng trên máy thật (xem KET-QUA-CHAY-THAT.md): chạy trực
      // tiếp (không bọc, hoặc bộ bọc lùi về mức none/off nên tiến
      // trình con trực tiếp vẫn là agent) thì SIGTERM là đủ và lịch
      // sự (agent nhận và chết ngay); nhưng ở mức namespaces/
      // network, tiến trình con trực tiếp là unshare, mà unshare
      // CHẶN SIGTERM trong lúc chờ việc con (thử thật: gửi SIGTERM
      // rồi chờ 3 giây, cả unshare lẫn việc con vẫn sống — trần
      // thời gian trượt tới khi việc tự xong). Chỉ SIGKILL giết
      // được unshare, và lúc đó cờ --kill-child (việc con đăng ký
      // chết-theo-tiến-trình-cha) kéo đúng agent chết theo ngay.
      // Tín hiệu này được truyền cho spawn qua tuỳ chọn killSignal
      // (áp cho cả đường giết khi tín hiệu hết giờ kích hoạt) và
      // dùng tay ở đường vượt trần đầu ra. (Đường backend sandbox
      // lấy tín hiệu này từ chính lần chạy backend dựng — cùng kỷ
      // luật, backend quyết.)
      killSignal =
        wrapped &&
        (wrapped.level === "jail" ||
          wrapped.level === "jail+pid" ||
          wrapped.level === "namespaces" ||
          wrapped.level === "network")
          ? "SIGKILL"
          : "SIGTERM";
    }

    // Trần thời gian HIỆU LỰC: trần riêng của việc (job.timeoutMs) nếu
    // có, không thì trần mặc định của OS truyền vào constructor — cùng
    // quy tắc như worker shell.
    const timeoutMs = job.timeoutMs ?? this.timeoutMs;

    return new Promise((resolve) => {
      // Trần thời gian: tín hiệu tự huỷ sau timeoutMs — tiến trình con
      // bị giết khi tín hiệu kích hoạt, bằng killSignal đã chọn ở trên
      // (spawn áp killSignal cho cả đường giết lúc hết giờ), không cần
      // hẹn giờ thủ công.
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      let timedOut = false;
      timeoutSignal.addEventListener(
        "abort",
        () => {
          timedOut = true;
        },
        { once: true },
      );

      // Sổ công sức: thời gian tường đo bằng đồng hồ ĐƠN ĐIỆU quanh
      // vòng đời tiến trình agent, CPU/bộ nhớ lấy mẫu từ /proc cho cả
      // cây tiến trình (xem infra/processSampler.ts) — cùng kỷ luật như
      // worker shell; không lấy được mẫu thì hai trường đó là null.
      const startedAt = performance.now();
      const child = spawn(spawnFile, spawnArgs, {
        signal: timeoutSignal,
        killSignal,
        stdio: ["pipe", "pipe", "pipe"],
        cwd: launch.cwd,
        // Env đã gột của cổng môi trường + các biến chủ cho phép
        // truyền qua envPassthrough (đã cộng ở trên).
        env: launchEnv,
      });
      // Lấy mẫu cây tiến trình chỉ khi lần chạy khai nó đại diện
      // trung thực cho việc (backend Docker khai false: tiến trình
      // con là CLI khách, số của nó không phải của việc trong hộp).
      const sampler =
        child.pid !== undefined &&
        (sandboxLaunch?.sampleProcessTree ?? true)
          ? startProcessSampler(child.pid)
          : null;

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      const onData = (chunk: Buffer): void => {
        if (truncated) {
          return;
        }
        totalBytes += chunk.length;
        if (totalBytes > MAX_OUTPUT_BYTES) {
          const keep = chunk.length - (totalBytes - MAX_OUTPUT_BYTES);
          chunks.push(chunk.subarray(0, Math.max(0, keep)));
          truncated = true;
          child.kill(killSignal);
          return;
        }
        chunks.push(chunk);
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);

      let settled = false;
      // Đích cuối của mọi nhánh kết quả: gắn SỔ CÔNG SỨC (thời lượng đo
      // đơn điệu + mẫu CPU/bộ nhớ + tín hiệu kết liễu) vào mọi kết quả;
      // khi có tầng cách ly, gắn thêm mức cách ly thực tế (nhân ghi sự
      // kiện job.isolation) và nối dòng "[cách ly: ...]" vào cuối đầu
      // ra — kể cả khi việc failed/hết giờ/bị cắt đầu ra, để hồ sơ việc
      // luôn nói rõ agent đã chạy trong hàng rào nào, tốn bao lâu. Cùng
      // cách worker shell làm.
      const settle = (
        result: WorkerResult,
        signal: string | null,
      ): void => {
        if (settled) {
          return;
        }
        settled = true;
        void (async () => {
          // Đóng proxy giấu khoá (nếu lần chạy này có dựng): nó chỉ
          // sống theo lần chạy — settle là đích cuối của MỌI nhánh
          // kết thúc nên đóng ở đây là đóng chắc chắn đúng một lần
          // (close() tự nó an toàn khi gọi lặp).
          await keyProxy?.close();
          // Lần chạy bị giết vì quá trần (thời gian/đầu ra) mà có
          // dãy kết liễu hộp (backend Docker — giết CLI không dừng
          // được container): chạy dãy đó TRƯỚC khi trả kết quả, để
          // khi kết quả về tay thì hộp đã chết thật.
          if ((timedOut || truncated) && sandboxLaunch?.forceKill) {
            await runForceKillSteps(sandboxLaunch.forceKill);
          }
          const sample = sampler?.stop() ?? null;
          const metrics: RunMetrics = {
            durationMs: Math.round(performance.now() - startedAt),
            cpuMs: sample?.cpuMs ?? null,
            peakMemoryBytes: sample?.peakMemoryBytes ?? null,
          };
          // KÊNH PHỤ USAGE (cải tiến 30): đọc file usage agent để
          // lại trong thư mục làm việc (nếu có), validate chặt qua
          // parseAgentUsageFile rồi gắn vào kết quả cho nhân điền
          // span tracing; file vắng/hỏng/sai dạng → usage vắng
          // lặng lẽ. File bị XOÁ ở đây trong mọi trường hợp — đích
          // kết thúc chạy trước khi nhân kiểm kê sản phẩm đầu ra
          // và bảng kê worktree, nên file không bao giờ lọt vào hồ
          // sơ việc.
          let usage: WorkerUsage | undefined;
          try {
            const usageText = await readFile(usageFilePath, "utf8");
            usage = parseAgentUsageFile(usageText) ?? undefined;
          } catch {
            usage = undefined;
          }
          await rm(usageFilePath, { force: true }).catch(() => {});
          const withMetrics: WorkerResult = {
            ...result,
            signal,
            metrics,
            ...(usage !== undefined ? { usage } : {}),
            // Mô tả lệnh agent đã che giấu bí mật — nhân ghi sự
            // kiện job.agent. Gắn ở đích cuối này để MỌI nhánh kết
            // thúc (xong/hỏng/quá trần/cắt đầu ra) đều mang nó.
            agentCommand: result.agentCommand ?? agentCommand,
          };
          if (!isolated) {
            resolve(withMetrics);
            return;
          }
          resolve({
            ...withMetrics,
            output: `${result.output}\n[${isolated.note}]`.trim(),
            isolation: { level: isolated.level, note: isolated.note },
          });
        })();
      };
      const collectOutput = (): string =>
        Buffer.concat(chunks).toString("utf8").trim();

      child.on("error", (error) => {
        // Lỗi khởi chạy (không tìm thấy lệnh...). Bị giết vì quá trần
        // thì sự kiện "close" xử lý (nhánh timedOut ở đó), không phải ở đây.
        const output = collectOutput();
        if (timedOut) {
          settle(
            {
              ok: false,
              exitCode: null,
              timedOut: true,
              output: `${output}\n[worker bị giết: quá thời gian cho phép ${formatTimeoutSeconds(timeoutMs)} (quá thời gian tối đa ${timeoutMs}ms)]`.trim(),
            },
            // Quá trần thì chính killSignal đã kết liễu tiến trình —
            // đó là tín hiệu trung thực của lần chạy này.
            killSignal,
          );
          return;
        }
        settle(
          {
            ok: false,
            exitCode: null,
            output: `${output}\n[không chạy được lệnh agent "${this.agentConfig.command}": ${error.message}]`.trim(),
          },
          null,
        );
      });

      child.on("close", (code, signal) => {
        const output = collectOutput();
        if (timedOut) {
          settle(
            {
              ok: false,
              exitCode: code,
              timedOut: true,
              output: `${output}\n[worker bị giết: quá thời gian cho phép ${formatTimeoutSeconds(timeoutMs)} (quá thời gian tối đa ${timeoutMs}ms)]`.trim(),
            },
            signal ?? killSignal,
          );
          return;
        }
        if (truncated) {
          settle(
            {
              ok: false,
              exitCode: code,
              output: `${output}\n[đầu ra vượt trần ${MAX_OUTPUT_BYTES} bytes — đã cắt và giết tiến trình]`.trim(),
            },
            signal,
          );
          return;
        }
        // Chết kiểu bị từ chối cấp phát dưới trần bộ nhớ đã đặt: ghi rõ
        // lý do vào đầu ra, cùng cách worker shell báo. Câu ghi chú
        // nói đúng cơ chế trần của lần chạy: ulimit ở đường thường,
        // cgroup ở hộp Docker.
        const memoryKilled =
          limitKb > 0 &&
          code !== 0 &&
          ((signal !== null && MEMORY_DEATH_SIGNALS.has(signal)) ||
            MEMORY_DEATH_TEXT.test(output));
        const memoryDeathNote =
          isolated?.level === "docker"
            ? `[worker bị giết: vượt giới hạn bộ nhớ ${limitMb}MB (trần cgroup của hộp Docker)]`
            : `[worker bị giết: vượt giới hạn bộ nhớ ${limitMb}MB (ulimit -v ${limitKb}KB)]`;
        settle(
          {
            ok: code === 0,
            exitCode: code,
            output: memoryKilled
              ? `${output}\n${memoryDeathNote}`.trim()
              : output,
          },
          signal,
        );
      });

      // Truyền prompt cho agent: qua stdin khi mẫu tham số không có
      // chỗ giữ chỗ "{prompt}"; khi có, prompt đã nằm trong tham số
      // nên stdin chỉ được đóng trống (agent nào đọc stdin vẫn nhận
      // EOF ngay, không treo chờ). Lệnh agent có thể thoát sớm —
      // lỗi ghi ống (EPIPE) khi đó là bình thường, bỏ qua.
      child.stdin.on("error", () => {});
      child.stdin.end(promptViaStdin ? job.commandLine : "", "utf8");
    });
  }
}
