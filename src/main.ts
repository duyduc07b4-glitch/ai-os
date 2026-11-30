#!/usr/bin/env node
// Điểm lắp ráp (composition root): nơi duy nhất nối ui -> domain -> infra.
// Đọc cấu hình cổng chính sách từ <data>/config.json nếu có (không có thì
// dùng cấu hình mặc định trong domain), dựng nhân, rồi giao cho CLI.
import { writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { Kernel } from "./domain/kernel.js";
import {
  defaultPolicyConfig,
  findInvalidInjectionCap,
  findInvalidMemoryWriteCap,
  findInvalidQueues,
  findInvalidTracingExport,
  normalizeQueues,
  normalizeTracingExport,
  type PolicyConfig,
} from "./domain/policy.js";
import {
  AgentWorker,
  type AgentKeyProxyConfig,
  type AgentWorkerConfig,
} from "./infra/agentWorker.js";
import { ConfigFileError, readConfigFile } from "./infra/configFile.js";
import { FileArtifactInventory } from "./infra/fileArtifactInventory.js";
import { FileDataLock } from "./infra/fileDataLock.js";
import {
  FileWorktreeApplier,
  FileWorktreeInventory,
} from "./infra/fileWorktree.js";
import { FileJobStore } from "./infra/fileJobStore.js";
import { FileJournal } from "./infra/fileJournal.js";
import { FileMemoryStore } from "./infra/fileMemoryStore.js";
import { FileStopSignal } from "./infra/fileStopSignal.js";
import { FileTraceStore } from "./infra/fileTraceStore.js";
import { HttpTraceExporter } from "./infra/httpTraceExporter.js";
import { UnshareIsolator } from "./infra/isolation.js";
import { MicroVmSandboxBackend } from "./infra/microvmSandbox.js";
import { MockWorker } from "./infra/mockWorker.js";
import {
  DockerSandboxBackend,
  NamespaceSandboxBackend,
} from "./infra/sandbox.js";
import { sleep } from "./infra/scheduler.js";
import { Sha256Hasher } from "./infra/sha256Hasher.js";
import { ShellWorker } from "./infra/shellWorker.js";
import { systemClock, uuidGen } from "./infra/system.js";
import { SandboxWorkerEnvironment } from "./infra/workerEnvironment.js";
import { runCli } from "./ui/cli.js";
import { isVersionRequest, versionLine } from "./ui/version.js";

function extractDataDir(argv: string[]): { dataDir: string; rest: string[] } {
  const idx = argv.indexOf("--data");
  if (idx < 0) {
    return { dataDir: ".ai-os-data", rest: argv };
  }
  const dataDir = argv[idx + 1] ?? ".ai-os-data";
  const rest = [...argv.slice(0, idx), ...argv.slice(idx + 2)];
  return { dataDir, rest };
}

/** Hình dạng file config.json: các trường cổng chính sách + mục agentWorker + token dashboard. */
interface OsConfigFile extends Partial<PolicyConfig> {
  agentWorker?: {
    command?: unknown;
    args?: unknown;
    envPassthrough?: unknown;
    keyProxy?: {
      enabled?: unknown;
      upstream?: unknown;
      keyEnv?: unknown;
      urlEnv?: unknown;
      port?: unknown;
    };
  };
  /** Công tắc mạng RIÊNG cho việc agent (mặc định false) — xem LoadedConfig.agentAllowNetwork. */
  agentAllowNetwork?: unknown;
  dashboardToken?: unknown;
}

interface LoadedConfig {
  policy: PolicyConfig;
  /** Cấu hình lệnh agent ngoài; null = chưa cấu hình (việc agent sẽ failed rõ lý do). */
  agentWorker: AgentWorkerConfig | null;
  /**
   * Công tắc MẠNG riêng cho việc agent (trường "agentAllowNetwork"
   * trong config.json, mặc định false): true = hộp của việc agent
   * được dùng mạng (để agent gọi API) — ghi chú cách ly của từng
   * lần chạy nói nổi bật chuyện này; việc shell không bao giờ được
   * hưởng. Chỉ có tác dụng khi agentWorker đã cấu hình.
   */
  agentAllowNetwork: boolean;
  /**
   * Token xác thực của bảng điều khiển web lấy từ trường "dashboardToken"
   * trong config.json; null = file không có. Biến môi trường
   * AI_OS_DASHBOARD_TOKEN (nếu đặt) THẮNG trường này — phân giải ở dưới.
   */
  dashboardToken: string | null;
}

async function loadConfig(dataDir: string): Promise<LoadedConfig> {
  const configPath = join(dataDir, "config.json");
  // File không tồn tại → null → cấu hình mặc định (chuyện bình thường).
  // File tồn tại mà HỎNG cú pháp → readConfigFile ném ConfigFileError:
  // lỗi đó KHÔNG được nuốt thành mặc định — nó đi thẳng ra ngoài và
  // điểm khởi động dừng hẳn kèm thông điệp rõ ràng (xem dưới).
  const parsedRaw = await readConfigFile(configPath);
  if (parsedRaw === null) {
    return {
      policy: defaultPolicyConfig,
      agentWorker: null,
      agentAllowNetwork: false,
      dashboardToken: null,
    };
  }
  if (
    typeof parsedRaw !== "object" ||
    Array.isArray(parsedRaw)
  ) {
    throw new ConfigFileError(
      `File cấu hình ${configPath} phải là một object JSON ({ ... }) — nội dung hiện tại không phải object. Sửa file rồi chạy lại; OS không chạy với cấu hình mặc định khi file cấu hình tồn tại mà sai dạng.`,
    );
  }
  const parsed = parsedRaw as OsConfigFile;
  const {
    agentWorker,
    agentAllowNetwork: rawAgentAllowNetwork,
    dashboardToken: rawDashboardToken,
    ...policyOverrides
  } = parsed;
  const dashboardToken =
    typeof rawDashboardToken === "string" && rawDashboardToken.length > 0
      ? rawDashboardToken
      : null;
  // Công tắc mạng cho việc agent phải là boolean tường minh — giá
  // trị lạ (chuỗi "true", số 1...) là lỗi cấu hình dừng ngay, vì
  // đây là công tắc AN TOÀN: hiểu nhầm mặc định của nó là mở một
  // hàng rào mà chủ không hề quyết.
  if (
    rawAgentAllowNetwork !== undefined &&
    typeof rawAgentAllowNetwork !== "boolean"
  ) {
    throw new ConfigFileError(
      `File cấu hình ${configPath}: trường "agentAllowNetwork" phải là boolean (true/false) — giá trị hiện tại: ${JSON.stringify(rawAgentAllowNetwork)}. Sửa file rồi chạy lại.`,
    );
  }
  const agentAllowNetwork = rawAgentAllowNetwork === true;
  // envPassthrough của agentWorker: danh sách TÊN biến môi trường
  // chủ cho phép truyền xuống việc agent. Tên biến sai dạng (rỗng,
  // chứa ký tự lạ) là lỗi cấu hình dừng ngay — một tên biến gõ sai
  // sẽ âm thầm không truyền được khoá và agent lỗi khó hiểu.
  let envPassthrough: string[] = [];
  if (agentWorker && agentWorker.envPassthrough !== undefined) {
    if (
      !Array.isArray(agentWorker.envPassthrough) ||
      agentWorker.envPassthrough.some(
        (name) =>
          typeof name !== "string" ||
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name),
      )
    ) {
      throw new ConfigFileError(
        `File cấu hình ${configPath}: trường "agentWorker.envPassthrough" phải là một mảng tên biến môi trường hợp lệ (chữ/số/gạch dưới, không bắt đầu bằng số) — giá trị hiện tại: ${JSON.stringify(agentWorker.envPassthrough)}. Sửa file rồi chạy lại.`,
      );
    }
    envPassthrough = agentWorker.envPassthrough as string[];
  }
  // Proxy giấu khoá của agentWorker (cải tiến 26): công tắc AN TOÀN
  // dạng opt-in — mặc định TẮT và khi tắt thì không gắn gì vào cấu
  // hình agent (hành vi đúng như trước). Khi chủ bật tường minh,
  // mọi trường của nó phải đúng dạng: đây là cơ chế quyết định
  // khoá API đi đường nào, hiểu nhầm một trường là agent gọi sai
  // upstream hoặc khoá đi sai đường trong im lặng — cùng kỷ luật
  // dừng khởi động như agentAllowNetwork/outputFilter ở trên.
  let keyProxy: AgentKeyProxyConfig | undefined;
  if (agentWorker && agentWorker.keyProxy !== undefined) {
    const rawProxy = agentWorker.keyProxy;
    if (
      typeof rawProxy !== "object" ||
      rawProxy === null ||
      Array.isArray(rawProxy)
    ) {
      throw new ConfigFileError(
        `File cấu hình ${configPath}: trường "agentWorker.keyProxy" phải là một object ({ ... }) — giá trị hiện tại: ${JSON.stringify(rawProxy)}. Sửa file rồi chạy lại.`,
      );
    }
    if (
      rawProxy.enabled !== undefined &&
      typeof rawProxy.enabled !== "boolean"
    ) {
      throw new ConfigFileError(
        `File cấu hình ${configPath}: trường "agentWorker.keyProxy.enabled" phải là boolean (true/false) — giá trị hiện tại: ${JSON.stringify(rawProxy.enabled)}. Sửa file rồi chạy lại.`,
      );
    }
    if (rawProxy.enabled === true) {
      let upstreamValid = false;
      if (
        typeof rawProxy.upstream === "string" &&
        rawProxy.upstream.length > 0
      ) {
        try {
          const parsedUpstream = new URL(rawProxy.upstream);
          upstreamValid =
            parsedUpstream.protocol === "http:" ||
            parsedUpstream.protocol === "https:";
        } catch {
          upstreamValid = false;
        }
      }
      if (!upstreamValid) {
        throw new ConfigFileError(
          `File cấu hình ${configPath}: trường "agentWorker.keyProxy.upstream" phải là một URL http/https đầy đủ của API agent (ví dụ "https://api.openai.com") — giá trị hiện tại: ${JSON.stringify(rawProxy.upstream)}. Sửa file rồi chạy lại.`,
        );
      }
      if (
        typeof rawProxy.keyEnv !== "string" ||
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(rawProxy.keyEnv)
      ) {
        throw new ConfigFileError(
          `File cấu hình ${configPath}: trường "agentWorker.keyProxy.keyEnv" phải là một TÊN biến môi trường hợp lệ chứa khoá API (chỉ tên biến — giá trị khoá không bao giờ nằm trong file này) — giá trị hiện tại: ${JSON.stringify(rawProxy.keyEnv)}. Sửa file rồi chạy lại.`,
        );
      }
      // Biến URL cho agent đọc: mặc định là biến bộ chuyển đóng gói
      // sẵn (adapters/openai-agent.mjs) vẫn đọc; chủ đổi được cho
      // agent CLI khác. Tên sai dạng là lỗi dừng ngay như keyEnv.
      let urlEnv = "AIOS_AGENT_API_URL";
      if (rawProxy.urlEnv !== undefined) {
        if (
          typeof rawProxy.urlEnv !== "string" ||
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(rawProxy.urlEnv)
        ) {
          throw new ConfigFileError(
            `File cấu hình ${configPath}: trường "agentWorker.keyProxy.urlEnv" phải là một TÊN biến môi trường hợp lệ — giá trị hiện tại: ${JSON.stringify(rawProxy.urlEnv)}. Sửa file rồi chạy lại.`,
          );
        }
        urlEnv = rawProxy.urlEnv;
      }
      let proxyPort = 0;
      if (rawProxy.port !== undefined) {
        if (
          typeof rawProxy.port !== "number" ||
          !Number.isInteger(rawProxy.port) ||
          rawProxy.port < 0 ||
          rawProxy.port > 65535
        ) {
          throw new ConfigFileError(
            `File cấu hình ${configPath}: trường "agentWorker.keyProxy.port" phải là một số nguyên từ 0 tới 65535 (0 = hệ điều hành chọn cổng trống theo lần chạy) — giá trị hiện tại: ${JSON.stringify(rawProxy.port)}. Sửa file rồi chạy lại.`,
          );
        }
        proxyPort = rawProxy.port;
      }
      keyProxy = {
        enabled: true,
        upstream: rawProxy.upstream as string,
        keyEnv: rawProxy.keyEnv,
        urlEnv,
        port: proxyPort,
      };
    }
  }
  const agentConfig: AgentWorkerConfig | null =
    agentWorker && typeof agentWorker.command === "string"
      ? {
          command: agentWorker.command,
          args: Array.isArray(agentWorker.args)
            ? agentWorker.args.filter(
                (arg): arg is string => typeof arg === "string",
              )
            : [],
          ...(envPassthrough.length > 0 ? { envPassthrough } : {}),
          ...(keyProxy ? { keyProxy } : {}),
        }
      : null;
  const policy: PolicyConfig = { ...defaultPolicyConfig, ...policyOverrides };
  // Các trường backend sandbox phải đúng dạng — giá trị lạ trong
  // config.json (gõ nhầm tên backend, ảnh rỗng, trần CPU âm) là lỗi
  // cấu hình phải dừng ngay kèm thông điệp rõ ràng, không được âm
  // thầm chạy với backend khác ý chủ (cùng kỷ luật "file cấu hình
  // hỏng thì không chạy mặc định" của readConfigFile).
  if (
    policy.workerSandbox !== "namespaces" &&
    policy.workerSandbox !== "docker" &&
    policy.workerSandbox !== "microvm"
  ) {
    throw new ConfigFileError(
      `File cấu hình ${configPath}: trường "workerSandbox" phải là "namespaces", "docker" hoặc "microvm" — giá trị hiện tại: ${JSON.stringify(policy.workerSandbox)}. Sửa file rồi chạy lại.`,
    );
  }
  if (
    typeof policy.workerDockerImage !== "string" ||
    policy.workerDockerImage.length === 0
  ) {
    throw new ConfigFileError(
      `File cấu hình ${configPath}: trường "workerDockerImage" phải là một chuỗi khác rỗng (tên ảnh Docker) — giá trị hiện tại: ${JSON.stringify(policy.workerDockerImage)}. Sửa file rồi chạy lại.`,
    );
  }
  if (
    typeof policy.workerDockerCpus !== "number" ||
    !Number.isFinite(policy.workerDockerCpus) ||
    policy.workerDockerCpus < 0
  ) {
    throw new ConfigFileError(
      `File cấu hình ${configPath}: trường "workerDockerCpus" phải là một số >= 0 (số CPU tối đa cho hộp Docker; 0 = không đặt trần) — giá trị hiện tại: ${JSON.stringify(policy.workerDockerCpus)}. Sửa file rồi chạy lại.`,
    );
  }
  // Ba trường đường dẫn của backend microVM phải là chuỗi. Chuỗi
  // RỖNG là hợp lệ và có nghĩa rõ ràng — "chưa cấu hình": backend
  // microVM khi đó không khả dụng và hạ cấp kèm cảnh báo trong
  // ghi chú của từng lần chạy (như máy không có Docker), không
  // phải lỗi dừng khởi động. Sai KIỂU (số, object...) mới là lỗi
  // cấu hình dừng ngay như các trường trên.
  for (const field of [
    "workerMicroVmRunner",
    "workerMicroVmKernelPath",
    "workerMicroVmRootfsPath",
  ] as const) {
    if (typeof policy[field] !== "string") {
      throw new ConfigFileError(
        `File cấu hình ${configPath}: trường "${field}" phải là một chuỗi (đường dẫn; chuỗi rỗng = chưa cấu hình microVM) — giá trị hiện tại: ${JSON.stringify(policy[field])}. Sửa file rồi chạy lại.`,
      );
    }
  }
  if (
    typeof policy.workerMicroVmCpus !== "number" ||
    !Number.isFinite(policy.workerMicroVmCpus) ||
    policy.workerMicroVmCpus < 0
  ) {
    throw new ConfigFileError(
      `File cấu hình ${configPath}: trường "workerMicroVmCpus" phải là một số >= 0 (số vCPU cho máy microVM; 0 = không khai trong đặc tả, runner tự quyết) — giá trị hiện tại: ${JSON.stringify(policy.workerMicroVmCpus)}. Sửa file rồi chạy lại.`,
    );
  }
  // Công tắc bộ lọc đầu ra (cải tiến 24) phải là boolean tường minh —
  // giá trị lạ (chuỗi "true", số 1...) là lỗi cấu hình dừng ngay, cùng
  // kỷ luật với công tắc mạng của việc agent: hiểu nhầm mặc định của
  // một công tắc là thay đổi hành vi trong im lặng.
  if (typeof policy.outputFilter !== "boolean") {
    throw new ConfigFileError(
      `File cấu hình ${configPath}: trường "outputFilter" phải là boolean (true/false) — giá trị hiện tại: ${JSON.stringify(policy.outputFilter)}. Sửa file rồi chạy lại.`,
    );
  }
  // Công tắc bộ nhớ dự án cho việc agent (cải tiến 28) cũng phải
  // là boolean tường minh — cùng kỷ luật với outputFilter: giá
  // trị lạ là lỗi cấu hình dừng ngay, vì hiểu nhầm mặc định của
  // công tắc này là prompt của agent bị đổi trong im lặng.
  if (typeof policy.agentMemory !== "boolean") {
    throw new ConfigFileError(
      `File cấu hình ${configPath}: trường "agentMemory" phải là boolean (true/false) — giá trị hiện tại: ${JSON.stringify(policy.agentMemory)}. Sửa file rồi chạy lại.`,
    );
  }
  // Công tắc ghi vết OpenTelemetry (cải tiến 29) cũng phải là
  // boolean tường minh — cùng kỷ luật với outputFilter/
  // agentMemory: giá trị lạ là lỗi cấu hình dừng ngay, vì hiểu
  // nhầm mặc định của nó là file vết phình ra (hoặc mất vết)
  // trong im lặng.
  if (typeof policy.tracing !== "boolean") {
    throw new ConfigFileError(
      `File cấu hình ${configPath}: trường "tracing" phải là boolean (true/false) — giá trị hiện tại: ${JSON.stringify(policy.tracing)}. Sửa file rồi chạy lại.`,
    );
  }
  // Đường XUẤT VẾT OTLP (cải tiến 38): vắng/null = không xuất
  // (hợp lệ, mặc định). Khi là object, URL phải parse được
  // thành http/https và timeoutMs (nếu có) phải là số nguyên
  // trong khoảng TRACING_EXPORT_TIMEOUT_RANGE — việc kiểm nằm
  // ở hàm thuần findInvalidTracingExport để kiểm thử độc lập
  // được; qua kiểm xong thì chuẩn hoá ngay (điền timeout mặc
  // định) để phần còn lại của điểm lắp ráp và nhân chỉ thấy
  // hình dạng đủ hai trường. Sai là ConfigFileError dừng ngay
  // như mọi khoá khác: một URL gõ nhầm mà chạy âm thầm nghĩa
  // là vết xuất đi nơi khác (hoặc mất) trong im lặng.
  const tracingExportProblem = findInvalidTracingExport(
    policy.tracingExport as unknown,
  );
  if (tracingExportProblem !== null) {
    throw new ConfigFileError(
      `File cấu hình ${configPath}: trường "tracingExport" không hợp lệ — ${tracingExportProblem}. Sửa file rồi chạy lại; đặt "tracingExport": null (hoặc bỏ hẳn khoá) để tắt xuất vết.`,
    );
  }
  policy.tracingExport = normalizeTracingExport(
    policy.tracingExport as unknown,
  );
  // Bốn khoá TRẦN TIÊM vào prompt agent (cải tiến 31) phải là số
  // nguyên trong khoảng hợp lệ (bảng INJECTION_CAP_RANGES ở
  // domain/policy.ts) — giá trị lạ (chuỗi, số lẻ, 0, âm, khổng
  // lồ) là lỗi cấu hình dừng ngay như các trường trên: một trần
  // sai hiểu nhầm trong im lặng sẽ hoặc tắt tiêm, hoặc phình
  // prompt của agent không giới hạn. Việc kiểm nằm ở hàm thuần
  // findInvalidInjectionCap để kiểm thử độc lập được.
  const invalidCap = findInvalidInjectionCap(policy);
  if (invalidCap !== null) {
    throw new ConfigFileError(
      `File cấu hình ${configPath}: trường "${invalidCap.field}" phải là một số nguyên từ ${invalidCap.min} tới ${invalidCap.max} (số ký tự trần tiêm vào prompt) — giá trị hiện tại: ${JSON.stringify(policy[invalidCap.field])}. Sửa file rồi chạy lại.`,
    );
  }
  // Ba khoá TRẦN GHI của kho nhớ dự án (cải tiến 44) cũng phải
  // là số nguyên trong khoảng hợp lệ (bảng
  // MEMORY_WRITE_CAP_RANGES ở domain/policy.ts) — cùng kỷ luật
  // với bốn khoá trần tiêm ở trên: một trần ghi sai hiểu nhầm
  // trong im lặng sẽ hoặc tắt việc ghi nhớ, hoặc để kho phình
  // không giới hạn. Việc kiểm nằm ở hàm thuần
  // findInvalidMemoryWriteCap để kiểm thử độc lập được.
  const invalidWriteCap = findInvalidMemoryWriteCap(policy);
  if (invalidWriteCap !== null) {
    throw new ConfigFileError(
      `File cấu hình ${configPath}: trường "${invalidWriteCap.field}" phải là một số nguyên từ ${invalidWriteCap.min} tới ${invalidWriteCap.max} (trần ghi của kho bộ nhớ dự án) — giá trị hiện tại: ${JSON.stringify(policy[invalidWriteCap.field])}. Sửa file rồi chạy lại.`,
    );
  }
  // Các HÀNG ĐỢI có tên và trần riêng của chúng (cải tiến 47):
  // khoá "queues" vắng = chỉ hàng đợi mặc định "default" (hợp
  // lệ, mặc định). Khi có mặt, mọi tên hàng đợi phải đúng dạng
  // và mọi cặp trần phải là số nguyên trong khoảng
  // QUEUE_CAP_RANGES — việc kiểm nằm ở hàm thuần
  // findInvalidQueues để kiểm thử độc lập được; qua kiểm xong
  // thì chuẩn hoá ngay (chỉ giữ hai trường trần mỗi mục) để
  // nhân chỉ thấy hình dạng sạch. Sai là ConfigFileError dừng
  // ngay như mọi khoá khác: một trần hàng đợi gõ nhầm mà chạy
  // âm thầm nghĩa là hàng đợi đó đóng băng (trần 0) hoặc nuốt
  // hết chu kỳ (trần khổng lồ) trong im lặng.
  const queuesProblem = findInvalidQueues(policy.queues as unknown);
  if (queuesProblem !== null) {
    throw new ConfigFileError(
      `File cấu hình ${configPath}: trường "queues" không hợp lệ — ${queuesProblem}. Sửa file rồi chạy lại; bỏ hẳn khoá "queues" để chỉ dùng hàng đợi mặc định "default".`,
    );
  }
  policy.queues = normalizeQueues(policy.queues as unknown);
  return {
    policy,
    agentWorker: agentConfig,
    agentAllowNetwork,
    dashboardToken,
  };
}

const { dataDir, rest } = extractDataDir(process.argv.slice(2));
// Yêu cầu xem phiên bản (cải tiến 36): trả lời NGAY TẠI ĐÂY, trước
// khi nạp cấu hình và dựng bất kỳ hạ tầng nào. `ai-os --version`
// phải chạy được ở bất kỳ thư mục nào — kể cả nơi thư mục dữ liệu
// chưa tồn tại hoặc config.json đang hỏng; nạp cấu hình trước sẽ
// biến một câu hỏi vô hại thành lỗi khởi động. runCli cũng tự
// nhận diện cùng ba dạng này (cho đường gọi lập trình/test), điểm
// khởi động chặn trước để bảo đảm tính chất trên ở tiến trình
// thật. Ghi bằng writeSync lên fd 1 rồi thoát ngay: dòng không
// bị cắt như khi process.exit chen vào một write chưa xả hết,
// và ống dẫn đã đóng sớm (EPIPE) cũng chỉ là thoát 0 lặng lẽ.
if (isVersionRequest(rest)) {
  try {
    writeSync(1, versionLine());
  } catch {
    // Đầu ra đã đóng — không còn gì để in, vẫn thoát 0.
  }
  process.exit(0);
}
let loaded: LoadedConfig;
try {
  loaded = await loadConfig(dataDir);
} catch (err) {
  // Cấu hình hỏng là lỗi của NGƯỜI CHẠY phải thấy tận mắt: in thông
  // điệp rõ ràng (tên file + vị trí lỗi do readConfigFile dựng) và
  // thoát mã 1 — không khởi động OS trên nền cấu hình sai.
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
const config = loaded.policy;

// Múi giờ của tiến trình cho LỊCH GIỜ TƯỜNG hằng ngày (--daily): Intl tự
// tôn trọng biến môi trường TZ nếu có, không thì dùng múi giờ hệ thống —
// nhân nhận đúng múi giờ này để dịch "HH:MM" sang mốc ISO (quy tắc ghi
// ở domain/wallclock.ts).
const osTimeZone =
  Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";

const hasher = new Sha256Hasher();
// KHOÁ thư mục dữ liệu: ĐÚNG MỘT thể hiện cho cả tiến trình — nhân
// giữ nó quanh mọi thao tác sửa trạng thái, nhật ký giữ nó quanh
// bước đọc-băm-cuối + ghi-thêm (hai nơi dùng chung một thể hiện nên
// tính lồng nhau của khoá xử lý được việc nhân gọi nhật ký trong lúc
// đang giữ khoá). Tiến trình ai-os thứ hai trên cùng thư mục dữ liệu
// sẽ nhận DataDirLockedError rõ ràng thay vì ghi đè lẫn nhau.
const dataLock = new FileDataLock(join(dataDir, "LOCK"));
const store = new FileJobStore(join(dataDir, "queue.json"));
const journal = new FileJournal(join(dataDir, "journal.jsonl"), hasher, dataLock);
// Kho BỘ NHỚ DỰ ÁN (cải tiến 28): thư mục con memory/ trong thư
// mục dữ liệu — do NHÂN quản lý, nằm ngoài hộp cát của mọi việc
// (hộp cát của việc nằm ở <data>/sandbox). File entries.jsonl
// ghi kiểu chỉ-ghi-thêm (xoá mục qua lệnh memory remove, cải
// tiến 32, là ghi-lại-nguyên-tử do nhân điều phối), dùng chung
// thể hiện khoá thư mục dữ liệu.
const memoryStore = new FileMemoryStore(
  join(dataDir, "memory", "entries.jsonl"),
  dataLock,
);
// Kho FILE VẾT (cải tiến 29): file traces.jsonl NGAY trong thư
// mục dữ liệu — mỗi lần chạy việc kết thúc sinh các span theo
// quy ước GenAI của OpenTelemetry khi công tắc "tracing" trong
// config.json bật (mặc định tắt, khi đó file không bao giờ được
// tạo). Chỉ-ghi-thêm + fsync như nhật ký, dùng chung thể hiện
// khoá thư mục dữ liệu; nhân ghi vết trong chu kỳ, lệnh `trace`
// đọc qua nhân.
const traceStore = new FileTraceStore(join(dataDir, "traces.jsonl"), dataLock);
// Bộ XUẤT VẾT OTLP (cải tiến 38): CHỈ dựng khi config.json đặt
// "tracingExport" — vắng/null thì không bộ xuất nào tồn tại,
// nhân không gọi cổng xuất và không kết nối mạng nào được mở
// vì vết (hành vi y hệt trước cải tiến 38). Khi dựng, URL +
// timeout lấy từ cấu hình đã kiểm hợp lệ + chuẩn hoá ở
// loadConfig; nhân vẫn kiểm lại tracingExport khác null trước
// mỗi lần xuất (phòng thủ hai lớp như cổng gộp worktree).
const traceExporter = config.tracingExport
  ? new HttpTraceExporter(
      config.tracingExport.url,
      config.tracingExport.timeoutMs,
    )
  : undefined;
const stopSignal = new FileStopSignal(join(dataDir, "STOP"));

// Cổng môi trường chạy đã thắt chặt, DÙNG CHUNG cho mọi worker thật:
// thư mục riêng của việc dưới <data>/sandbox + biến môi trường đã gột
// (xem infra/workerEnvironment.ts). Cấu hình worktree đi kèm: thư mục
// dữ liệu của OS được phân giải TUYỆT ĐỐI để cổng dựng hàng rào chống
// chồng lấp với thư mục nguồn worktree (nguồn chứa/nằm trong thư mục
// dữ liệu đều bị cấm — xem infra/fileWorktree.ts).
const workerEnvironment = new SandboxWorkerEnvironment(
  join(dataDir, "sandbox"),
  process.env,
  { dataDir: resolve(dataDir) },
);

// TẦNG CÁCH LY mức hệ điều hành bằng namespace (unshare), DÙNG CHUNG
// cho cả worker shell lẫn worker agent, với công tắc workerIsolation
// trong cấu hình: bật (mặc định) thì tự dò khả năng của máy MỘT lần
// (kết quả dò được nhớ trong bộ bọc dùng chung này), không dùng được
// thì lùi về cổng môi trường — mức thực tế luôn ghi vào kết quả +
// nhật ký (sự kiện job.isolation) cho cả hai loại việc. Công tắc
// RIÊNG workerFilesystemIsolation (mặc định bật) điều khiển mức gốc
// file riêng ("jail") dựng bằng bind mount + chroot trong mount
// namespace — tắt riêng nó thì việc dừng ở mức namespaces. Công tắc
// RIÊNG workerPidIsolation (mặc định bật) điều khiển PID namespace
// trong mức jail (mức "jail+pid") — tắt riêng nó thì việc ở mức jail
// thường, dùng chung namespace tiến trình với máy chủ.
const workerIsolator = new UnshareIsolator({
  enabled: config.workerIsolation,
  filesystemEnabled: config.workerFilesystemIsolation,
  pidEnabled: config.workerPidIsolation,
});

// BACKEND SANDBOX (cổng SandboxBackend của domain): cả hai worker
// chạy qua MỘT backend được chọn bằng config.workerSandbox.
// "namespaces" (mặc định) = backend namespace bọc đúng bộ bọc
// unshare ở trên — hành vi như cũ. "docker" = mỗi lần chạy một hộp
// Docker dùng-một-lần (ảnh config.workerDockerImage, trần CPU
// config.workerDockerCpus, trần bộ nhớ lấy từ workerMemoryLimitMb
// thành trần cgroup); máy không có Docker thì backend tự hạ xuống
// backend namespace này và ghi chú của từng lần chạy nói nổi bật
// chuyện hạ cấp — mức ghi vào nhật ký luôn là mức thật.
// "microvm" = mỗi lần chạy một microVM dùng-một-lần qua lệnh
// runner config.workerMicroVmRunner (kernel/rootfs từ hai trường
// workerMicroVm*, số vCPU từ workerMicroVmCpus, RAM lấy từ
// workerMemoryLimitMb, đặc tả máy ghi vào <data>/vm-specs).
// Chuỗi hạ cấp TỪNG NẤC: microVM không khả dụng → Docker →
// namespace; mỗi nấc tự ghi cảnh báo hạ cấp của nó vào ghi chú,
// và mức ghi vào nhật ký là mức của nấc thật sự đã chạy.
const namespaceBackend = new NamespaceSandboxBackend(workerIsolator);
const dockerBackend = new DockerSandboxBackend({
  image: config.workerDockerImage,
  cpus: config.workerDockerCpus,
  fallback: namespaceBackend,
});
const sandboxBackend =
  config.workerSandbox === "docker"
    ? dockerBackend
    : config.workerSandbox === "microvm"
      ? new MicroVmSandboxBackend({
          runner: config.workerMicroVmRunner,
          kernelImagePath: config.workerMicroVmKernelPath,
          rootfsPath: config.workerMicroVmRootfsPath,
          cpus: config.workerMicroVmCpus,
          // Đường dẫn TUYỆT ĐỐI: runner chạy với thư mục làm việc
          // là thư mục việc, đường tương đối sẽ lạc (xem
          // MicroVmSandboxBackendOptions.specDir).
          specDir: join(resolve(dataDir), "vm-specs"),
          fallback: dockerBackend,
        })
      : namespaceBackend;

// Worker shell — dùng cho việc loại shell VÀ cho bước KIỂM CHỨNG
// (cải tiến 27): lệnh kiểm chứng của một việc là một dòng lệnh shell,
// nên nhân mượn đúng bộ chạy này (cùng cổng môi trường, cùng backend
// sandbox, cùng trần bộ nhớ) để chạy nó trong thư mục riêng của việc
// sau mỗi lần chạy thành công.
const shellWorker = new ShellWorker(config.workerTimeoutMs, {
  environment: workerEnvironment,
  memoryLimitMb: config.workerMemoryLimitMb,
  backend: sandboxBackend,
});

const kernel = new Kernel({
  store,
  journal,
  stopSignal,
  dataLock,
  // Bộ kiểm kê sản phẩm đầu ra trên CÙNG gốc hộp cát mà cổng môi trường
  // cho worker chạy: việc "done" xong là nhân kiểm kê thư mục riêng của
  // nó và lưu danh sách file (kèm mã băm) vào hồ sơ việc.
  artifactInventory: new FileArtifactInventory(join(dataDir, "sandbox")),
  // Bộ sổ sách worktree trên CÙNG gốc hộp cát: lần chạy của việc
  // worktree kết thúc là nhân tính bảng kê thay đổi của bản sao so
  // với nguồn, lưu vào hồ sơ việc, rồi dọn bản sao.
  worktreeInventory: new FileWorktreeInventory(join(dataDir, "sandbox")),
  // Bộ GỘP worktree trên CÙNG gốc hộp cát: đọc khu bản chụp mà bộ
  // sổ sách đã chụp lúc lần chạy kết thúc, kiểm chứng nguồn còn
  // nguyên trạng rồi mới ghi về nguồn khi CHỦ gọi lệnh
  // apply-worktree — nhân không bao giờ tự gộp trong chu kỳ chạy.
  worktreeApplier: new FileWorktreeApplier(join(dataDir, "sandbox")),
  workers: {
    // Worker shell chạy qua cổng môi trường trên, giới hạn bộ nhớ từ
    // cấu hình, và backend sandbox dùng chung ở trên.
    shell: shellWorker,
    mock: new MockWorker(),
    // Worker agent chỉ được lắp khi config.json có mục "agentWorker" —
    // chưa cấu hình thì việc loại agent failed kèm lý do rõ ràng từ nhân.
    // Agent cũng chạy qua CÙNG cổng môi trường + cùng giới hạn bộ nhớ
    // (thi hành bằng vỏ bọc ulimit + exec — xem infra/agentWorker.ts)
    // và CÙNG backend sandbox (bọc theo mảng tham số).
    ...(loaded.agentWorker
      ? {
          agent: new AgentWorker(loaded.agentWorker, config.workerTimeoutMs, {
            environment: workerEnvironment,
            memoryLimitMb: config.workerMemoryLimitMb,
            backend: sandboxBackend,
            // Công tắc mạng RIÊNG của việc agent (mặc định tắt) —
            // chỉ worker này nhận, worker shell không có.
            allowNetwork: loaded.agentAllowNetwork,
          }),
        }
      : {}),
  },
  // Bộ chạy LỆNH KIỂM CHỨNG (cải tiến 27): chính worker shell ở
  // trên — lệnh kiểm chứng chạy trong thư mục riêng của việc, qua
  // cùng hộp cát, sau mỗi lần chạy thành công của việc có đặt lệnh
  // kiểm chứng (add --verify).
  verifyWorker: shellWorker,
  // Kho BỘ NHỚ DỰ ÁN (cải tiến 28): nhân tiêm mục liên quan vào
  // prompt việc agent + trích dòng AIOS-MEMORY: vào kho khi công
  // tắc agentMemory trong config.json bật (mặc định tắt); lệnh
  // CLI `memory` của chủ dùng cùng kho này qua nhân.
  memoryStore,
  // Kho FILE VẾT (cải tiến 29): nhân ghi span cho mỗi lần chạy
  // khi công tắc tracing bật; lệnh CLI `trace` + mục token của
  // `stats` đọc cùng kho này qua nhân.
  traceStore,
  // Bộ XUẤT VẾT OTLP (cải tiến 38): undefined khi cấu hình
  // không đặt tracingExport — nhân khi đó không xuất gì cả.
  ...(traceExporter ? { traceExporter } : {}),
  clock: systemClock,
  idGen: uuidGen,
  sleeper: { sleep },
  config,
  timeZone: osTimeZone,
});

// Token bảng điều khiển: biến môi trường thắng file cấu hình; cả hai
// đều không có thì null — lệnh dashboard sẽ từ chối khởi động (không
// chạy mở). Token chỉ sống trong bộ nhớ tiến trình dashboard, không
// bao giờ được ghi xuống thư mục dữ liệu hay nhật ký.
const envDashboardToken = process.env.AI_OS_DASHBOARD_TOKEN;
const dashboardToken =
  envDashboardToken && envDashboardToken.length > 0
    ? envDashboardToken
    : loaded.dashboardToken;

const exitCode = await runCli(rest, {
  kernel,
  journal,
  hasher,
  config,
  isStopped: () => stopSignal.isStopped(),
  engageStop: () => stopSignal.engage(systemClock.nowIso()),
  releaseStop: () => stopSignal.release(),
  dashboardToken,
});
process.exitCode = exitCode;
